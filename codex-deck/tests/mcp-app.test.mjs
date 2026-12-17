import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_MIME_TYPE, APP_RESOURCE_URI, createMcpAppHandler } from '../mcp/server.mjs';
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
  assert.ok(html.includes('codex_deck_api'));
  assert.ok(!/<script[^>]+src=/i.test(html), 'MCP App HTML must be self-contained with no external script src');
  assert.ok(!/<link[^>]+href=/i.test(html), 'MCP App HTML must be self-contained with no external stylesheet href');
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
