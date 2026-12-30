import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  APP_MIME_TYPE,
  APP_RESOURCE_URI,
  UI_SCRIPT_FILES,
  UI_STYLE_FILES,
  buildSelfContainedAppHtml,
  createMcpAppHandler,
} from '../mcp/server.mjs';
import { createEventBus } from '../sidecars/codex-deck/server/sse.mjs';
import { startHttpServer } from '../sidecars/codex-deck/server/http.mjs';

test('MCP App server advertises global left-sidebar entrypoint, app-only visibility, and self-contained HTML', async () => {
  const handler = createMcpAppHandler();

  const init = await handler.handleRequest({ method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.ok(init.capabilities.tools);
  assert.ok(init.capabilities.resources);

  const toolsRes = await handler.handleRequest({ method: 'tools/list' });
  const openTool = toolsRes.tools.find((t) => t.name === 'open_codex_deck');
  const apiTool = toolsRes.tools.find((t) => t.name === 'codex_deck_api');
  assert.ok(openTool, 'open_codex_deck tool must exist');
  assert.ok(apiTool, 'codex_deck_api tool must exist');
  assert.equal(openTool._meta.ui.resourceUri, APP_RESOURCE_URI);
  assert.deepEqual(openTool._meta.ui.visibility, ['app']);
  assert.deepEqual(openTool._meta['com.google.antigravity/ui'].entrypoints, [
    { type: 'global', title: 'Codex Deck' },
  ]);
  assert.deepEqual(apiTool._meta.ui.visibility, ['app']);

  const resList = await handler.handleRequest({ method: 'resources/list' });
  assert.equal(resList.resources[0].uri, APP_RESOURCE_URI);
  assert.equal(resList.resources[0].mimeType, APP_MIME_TYPE);

  const resRead = await handler.handleRequest({ method: 'resources/read', params: { uri: APP_RESOURCE_URI } });
  const html = resRead.contents[0].text;
  assert.equal(resRead.contents[0].mimeType, APP_MIME_TYPE);
  assert.ok(html.includes('ui/initialize'));
  assert.ok(html.includes('ui/open-link'), 'MCP App bridge must support ui/open-link');
  assert.ok(html.includes('openLink:'), 'window.sidecar must expose openLink');
  assert.ok(html.includes('codex_deck_api'));
  assert.ok(buildSelfContainedAppHtml().includes('ui/open-link'));
  assert.ok(buildSelfContainedAppHtml().includes('openLink:'));
  assert.ok(html.includes('<style id="cd-app-style">'), 'app stylesheet must have id="cd-app-style" for hot-reload');
  assert.ok(html.includes("['--editor-font-family', '--font-mono']"), 'must map host --font-mono to --editor-font-family');
  assert.ok(html.includes('cd-host-fonts'), 'must inject host @font-face CSS from hostContext.styles.css.fonts');
  assert.ok(!/<script[^>]+src=/i.test(html), 'MCP App HTML must be self-contained with no external script src');
  assert.ok(!/<link[^>]+href=/i.test(html), 'MCP App HTML must be self-contained with no external stylesheet href');

  // Guard: EVERY inline <script> inside the MCP App HTML must parse cleanly (prevents template-literal escape bugs)
  const inlineScripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(inlineScripts.length >= UI_SCRIPT_FILES.length + 2, 'must include boot, bridge, and all UI module scripts');
  for (let i = 0; i < inlineScripts.length; i += 1) {
    assert.doesNotThrow(
      () => new Function(inlineScripts[i][1]),
      `inline script #${i} in buildSelfContainedAppHtml() must be valid JavaScript`,
    );
  }

  // Guard: execute the MCP bridge script in a sandboxed VM and verify window.sidecar + openFile URI handling
  const bridgeScript = inlineScripts.find((m) => m[1].includes('window.sidecar ='))?.[1];
  assert.ok(bridgeScript, 'must find MCP bridge script attaching window.sidecar');
  const sentMessages = [];
  const listeners = new Map();
  const mockWin = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    parent: {
      postMessage(msg) {
        sentMessages.push(msg);
        if (msg && msg.id !== undefined && msg.method === 'ui/initialize') {
          queueMicrotask(() => {
            for (const fn of listeners.get('message') || []) {
              fn({ data: { jsonrpc: '2.0', id: msg.id, result: { hostCapabilities: { openLinks: {} }, hostContext: {} } } });
            }
          });
        } else if (msg && msg.id !== undefined && msg.method === 'com.google.antigravity/toggle-aux-pane') {
          queueMicrotask(() => {
            for (const fn of listeners.get('message') || []) {
              fn({ data: { jsonrpc: '2.0', id: msg.id, result: {} } });
            }
          });
        }
      },
    },
  };
  const mockDoc = {
    documentElement: { style: { setProperty() {} }, dataset: {} },
    head: { appendChild() {} },
    getElementById() { return null; },
    createElement() { return { id: '', textContent: '' }; },
  };
  const ctx = vm.createContext({
    window: mockWin,
    document: mockDoc,
    setTimeout,
    clearTimeout,
    Map,
    Promise,
    Error,
    Object,
    Array,
    String,
    JSON,
    encodeURI,
  });
  vm.runInContext(bridgeScript, ctx);
  assert.equal(mockWin.sidecar?.isMcpApp, true);
  assert.equal(typeof mockWin.sidecar?.fetch, 'function');
  assert.equal(typeof mockWin.sidecar?.openLink, 'function');
  assert.equal(typeof mockWin.sidecar?.openFile, 'function');
  const winFileRes = await mockWin.sidecar.openFile('C:\\Users\\demo\\a b.js');
  assert.equal(winFileRes.opened, true);
  assert.equal(winFileRes.uri, 'file:///C:/Users/demo/a%20b.js');
  const posixFileRes = await mockWin.sidecar.openFile('/home/wjh/app.js');
  assert.equal(posixFileRes.opened, true);
  assert.equal(posixFileRes.uri, 'file:///home/wjh/app.js');
});

test('MCP App codex_deck_api proxies authenticated REST and event poll calls via runtime.json and blocks non-/api paths', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codex-deck-mcp-test-'));
  const publicDir = mkdtempSync(join(tmpdir(), 'codex-deck-mcp-pub-'));
  writeFileSync(join(publicDir, 'index.html'), '<html></html>');
  const token = 'mcp-bridge-token';
  const bus = createEventBus({ keepaliveMs: 0 });
  const mockOrchestrator = {
    async bootstrap() {
      return { codex: { available: true, mode: 'app-server' }, models: [], projects: [], threads: [], pendingApprovals: [] };
    },
  };
  const srv = await startHttpServer({
    orchestrator: mockOrchestrator,
    bus,
    publicDir,
    port: 0,
    token,
  });

  try {
    writeFileSync(
      join(dataDir, 'runtime.json'),
      JSON.stringify({ port: srv.port, token, origin: srv.origin, pid: process.pid })
    );

    const handler = createMcpAppHandler({ dataDir });

    // SSRF / path guard
    const badPath = await handler.handleRequest({
      method: 'tools/call',
      params: { name: 'codex_deck_api', arguments: { method: 'GET', path: '/preload.js' } },
    });
    assert.equal(badPath.isError, true);
    assert.equal(badPath.structuredContent.status, 400);

    // Bootstrap proxy
    const bootCall = await handler.handleRequest({
      method: 'tools/call',
      params: { name: 'codex_deck_api', arguments: { method: 'GET', path: '/api/bootstrap' } },
    });
    assert.equal(bootCall.structuredContent.status, 200);
    const bootJson = JSON.parse(bootCall.structuredContent.bodyText);
    assert.equal(bootJson.codex.available, true);

    // Event ring-buffer poll proxy
    bus.broadcast('thread_updated', { thread: { id: 't-1', title: 'Hello' } });
    const poll1 = await handler.handleRequest({
      method: 'tools/call',
      params: { name: 'codex_deck_api', arguments: { method: 'GET', path: '/api/events/poll?since=0' } },
    });
    const p1 = JSON.parse(poll1.structuredContent.bodyText);
    assert.equal(p1.headSeq, 1);

    bus.broadcast('turn_event', { threadId: 't-1', turnId: 'turn-1', event: { type: 'text_delta', text: 'hi' } });
    const poll2 = await handler.handleRequest({
      method: 'tools/call',
      params: { name: 'codex_deck_api', arguments: { method: 'GET', path: `/api/events/poll?since=${p1.headSeq}` } },
    });
    const p2 = JSON.parse(poll2.structuredContent.bodyText);
    assert.equal(p2.headSeq, 2);
    assert.equal(p2.events.length, 1);
    assert.equal(p2.events[0].event, 'turn_event');
  } finally {
    await srv.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(publicDir, { recursive: true, force: true });
  }
});

test('MCP App supports GET /api/mcp-ui/bundle live disk reload and POST /api/system/restart', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codex-deck-mcp-restart-data-'));
  const publicDir = mkdtempSync(join(tmpdir(), 'codex-deck-mcp-restart-pub-'));
  for (const file of UI_STYLE_FILES) {
    const abs = join(publicDir, ...file.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, `/* ${file} v1 */`);
  }
  for (const file of UI_SCRIPT_FILES) {
    const abs = join(publicDir, ...file.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, `/* ${file} v1 */`);
  }

  let restartCount = 0;
  const bus = createEventBus({ keepaliveMs: 0 });
  const mockOrchestrator = {
    async bootstrap() {
      return { codex: { available: true, mode: 'app-server' }, models: [], projects: [], threads: [], pendingApprovals: [] };
    },
    async restartProvider() {
      restartCount += 1;
      return { ok: true };
    },
  };
  const token = 'mcp-restart-token';
  const srv = await startHttpServer({
    orchestrator: mockOrchestrator,
    bus,
    publicDir,
    port: 0,
    token,
  });

  const handler = createMcpAppHandler({ dataDir, publicDir });
  try {
    // 1. Live UI bundle returns fresh concatenated CSS & all 11 JS modules from disk
    const b1Res = await handler.handleRequest({
      method: 'tools/call',
      params: { name: 'codex_deck_api', arguments: { method: 'GET', path: '/api/mcp-ui/bundle' } },
    });
    assert.equal(b1Res.structuredContent.status, 200);
    const b1 = JSON.parse(b1Res.structuredContent.bodyText);
    assert.equal(b1.ok, true);
    assert.equal(b1.css, UI_STYLE_FILES.map((f) => `/* ${f} v1 */`).join('\n'));
    assert.deepEqual(b1.scripts.map((s) => s.name), UI_SCRIPT_FILES);
    assert.deepEqual(b1.scripts.map((s) => s.file), UI_SCRIPT_FILES);
    assert.equal(b1.scripts.at(-1).code, '/* app.js v1 */');

    // Update files on disk and confirm next bundle call picks up latest content immediately
    const changedCss = 'styles/30-chat.css';
    const changedView = 'views/chat-view.js';
    writeFileSync(join(publicDir, ...changedCss.split('/')), `/* ${changedCss} v2 */`);
    writeFileSync(join(publicDir, ...changedView.split('/')), `/* ${changedView} v2 */`);
    writeFileSync(join(publicDir, 'app.js'), '/* app.js v2 */');
    const b2Res = await handler.handleRequest({
      method: 'tools/call',
      params: { name: 'codex_deck_api', arguments: { method: 'GET', path: '/api/mcp-ui/bundle' } },
    });
    const b2 = JSON.parse(b2Res.structuredContent.bodyText);
    assert.equal(
      b2.css,
      UI_STYLE_FILES.map((f) => `/* ${f} ${f === changedCss ? 'v2' : 'v1'} */`).join('\n'),
    );
    const chatViewEntry = b2.scripts.find((s) => s.name === changedView);
    assert.equal(chatViewEntry?.code, `/* ${changedView} v2 */`);
    assert.equal(b2.scripts.at(-1).code, '/* app.js v2 */');

    // 2. Restart against external sidecar (provider-restart mode)
    writeFileSync(
      join(dataDir, 'runtime.json'),
      JSON.stringify({ port: srv.port, token, origin: srv.origin, pid: process.pid, startedAt: Date.now() })
    );
    const restartRes = await handler.handleRequest({
      method: 'tools/call',
      params: { name: 'codex_deck_api', arguments: { method: 'POST', path: '/api/system/restart' } },
    });
    assert.equal(restartRes.structuredContent.status, 200);
    const restartBody = JSON.parse(restartRes.structuredContent.bodyText);
    assert.equal(restartBody.ok, true);
    assert.equal(restartBody.mode, 'provider-restart');
    assert.equal(restartCount, 1);
  } finally {
    await handler.shutdown();
    await srv.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(publicDir, { recursive: true, force: true });
  }
});

test('MCP App concurrent codex_deck_api calls await in-flight POST /api/system/restart instead of spawning embeddedSidecar', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codex-deck-mcp-race-data-'));
  const publicDir = mkdtempSync(join(tmpdir(), 'codex-deck-mcp-race-pub-'));
  writeFileSync(join(publicDir, 'index.html'), '<html></html>');
  const runtimePath = join(dataDir, 'runtime.json');
  const tokenOld = 'race-token-old';
  const tokenNew = 'race-token-new';
  const bus = createEventBus({ keepaliveMs: 0 });
  const srvOld = await startHttpServer({
    orchestrator: {
      async bootstrap() {
        return { source: 'old-external', codex: { available: true, mode: 'app-server' }, models: [], projects: [], threads: [], pendingApprovals: [] };
      },
      async restartProvider() {
        // Simulate external sidecar restart window where runtime.json is unlinked before the new sidecar boots.
        rmSync(runtimePath, { force: true });
        await new Promise((r) => setTimeout(r, 120));
        writeFileSync(
          runtimePath,
          JSON.stringify({ port: srvNew.port, token: tokenNew, origin: srvNew.origin, pid: process.pid + 1, startedAt: Date.now() })
        );
        return { ok: true, mode: 'provider-restart' };
      },
    },
    bus,
    publicDir,
    port: 0,
    token: tokenOld,
  });
  const srvNew = await startHttpServer({
    orchestrator: {
      async bootstrap() {
        return { source: 'new-external', codex: { available: true, mode: 'app-server' }, models: [], projects: [], threads: [], pendingApprovals: [] };
      },
    },
    bus,
    publicDir,
    port: 0,
    token: tokenNew,
  });

  const handler = createMcpAppHandler({ dataDir, publicDir, retryDelayMs: 30, maxReconnectWaitMs: 600 });
  try {
    writeFileSync(
      runtimePath,
      JSON.stringify({ port: srvOld.port, token: tokenOld, origin: srvOld.origin, pid: process.pid, startedAt: Date.now() })
    );

    const restartPromise = handler.handleRequest({
      method: 'tools/call',
      params: { name: 'codex_deck_api', arguments: { method: 'POST', path: '/api/system/restart' } },
    });
    // Kick off a concurrent API request while runtime.json is missing mid-restart.
    await new Promise((r) => setTimeout(r, 30));
    const concurrentBootPromise = handler.handleRequest({
      method: 'tools/call',
      params: { name: 'codex_deck_api', arguments: { method: 'GET', path: '/api/bootstrap' } },
    });

    const [restartRes, bootRes] = await Promise.all([restartPromise, concurrentBootPromise]);
    assert.equal(restartRes.structuredContent.status, 200);
    const restartBody = JSON.parse(restartRes.structuredContent.bodyText);
    assert.equal(restartBody.ok, true);
    assert.equal(restartBody.mode, 'provider-restart');

    assert.equal(bootRes.structuredContent.status, 200);
    const bootBody = JSON.parse(bootRes.structuredContent.bodyText);
    assert.equal(bootBody.source, 'new-external', 'concurrent call must hit the restarted external sidecar, not an embeddedSidecar');
  } finally {
    await handler.shutdown();
    await srvOld.close();
    await srvNew.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(publicDir, { recursive: true, force: true });
  }
});
