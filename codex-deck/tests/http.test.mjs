import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  findPreloadJs,
  startHttpServer,
  verifySidecarToken,
} from '../sidecars/codex-deck/server/http.mjs';

function createMockBus() {
  const clients = new Set();
  return {
    addClient(req, res) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ ts: 1234 })}\n\n`);
      clients.add(res);
      const cleanup = () => clients.delete(res);
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);
    },
    broadcast(eventName, payload) {
      const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
      for (const res of clients) {
        if (!res.writableEnded) {
          res.write(chunk);
        }
      }
    },
    clientCount() {
      return clients.size;
    },
    closeAll() {
      for (const res of clients) {
        if (!res.writableEnded) {
          res.end();
        }
      }
      clients.clear();
    },
  };
}

function createMockOrchestrator() {
  const calls = [];
  const nextErrorByMethod = new Map();

  const record = (name, args, result) => {
    calls.push({ name, args });
    if (nextErrorByMethod.has(name)) {
      const err = nextErrorByMethod.get(name);
      nextErrorByMethod.delete(name);
      throw err;
    }
    return result;
  };

  return {
    calls,
    failNext(method, err) {
      nextErrorByMethod.set(method, err);
    },
    async bootstrap() {
      return record('bootstrap', [], {
        codex: { available: true, mode: 'app-server' },
        models: [],
        cliSettings: { config: null, permissionProfiles: [], experimentalFeatures: [] },
        projects: [],
        threads: [],
        pendingApprovals: [],
      });
    },
    async getCliSettings() {
      return record('getCliSettings', [], {
        config: { model: 'gpt-6.3-astra', serviceTier: 'priority', features: { goals: true } },
        permissionProfiles: [{ id: 'default', description: 'Default', allowed: true }],
        experimentalFeatures: [{ name: 'goals', stage: 'beta', enabled: true }],
      });
    },
    async setExperimentalFeature(name, enabled) {
      return record('setExperimentalFeature', [name, enabled], {
        ok: true,
        name,
        enabled,
        cliSettings: { config: null, permissionProfiles: [], experimentalFeatures: [] },
      });
    },
    async getThreadGoal(id) {
      return record('getThreadGoal', [id], {
        goal: { objective: 'Keep green', status: 'active' },
      });
    },
    async setThreadGoal(id, body) {
      return record('setThreadGoal', [id, body], {
        goal: { ...body, status: body.status || 'active' },
      });
    },
    async clearThreadGoal(id) {
      return record('clearThreadGoal', [id], { ok: true });
    },
    async addProject(body) {
      return record('addProject', [body], { id: 'proj-1', ...body });
    },
    async removeProject(id) {
      return record('removeProject', [id], { ok: true, id });
    },
    async createThread(body) {
      return record('createThread', [body], { thread: { id: 'thread-1', ...body } });
    },
    async getThreadDetail(id) {
      return record('getThreadDetail', [id], {
        thread: { id },
        turns: [],
        pendingApprovals: [],
      });
    },
    async updateThread(id, body) {
      return record('updateThread', [id, body], { id, ...body });
    },
    async deleteThread(id, opts) {
      return record('deleteThread', [id, opts], { ok: true, id, ...opts });
    },
    async startTurn(id, body) {
      return record('startTurn', [id, body], {
        turnId: 'turn-1',
        turn: { id: 'turn-1', threadId: id, prompt: body.prompt },
      });
    },
    async steerTurn(id, body) {
      return record('steerTurn', [id, body], { ok: true, id, ...body });
    },
    async abortTurn(id) {
      return record('abortTurn', [id], { ok: true, id });
    },
    async resolveApproval(id, body) {
      return record('resolveApproval', [id, body], { ok: true, approvalId: id, ...body });
    },
    async getThreadDiff(id) {
      return record('getThreadDiff', [id], {
        isGitRepo: true,
        branch: 'main',
        files: [],
        summary: { filesChanged: 0, additions: 0, deletions: 0 },
        diff: '',
        truncated: false,
      });
    },
    async mergeWorktree(id, body) {
      return record('mergeWorktree', [id, body], { ok: true, id, ...body });
    },
    async cleanupWorktree(id) {
      return record('cleanupWorktree', [id], { ok: true, id });
    },
    async restartProvider() {
      return record('restartProvider', [], { ok: true });
    },
    getSideChat(id, opts) {
      return record('getSideChat', [id, opts], {
        threadId: id,
        activeSideChatId: opts?.sideChatId || 'sc_default',
        sideChatId: opts?.sideChatId || 'sc_default',
        sessions: [{ id: opts?.sideChatId || 'sc_default', sideChatId: opts?.sideChatId || 'sc_default', threadId: id, title: '', model: null, reasoningEffort: null, sideProviderThreadId: null, forkedFromProviderThreadId: null, status: 'idle', turns: [] }],
        title: '',
        model: null,
        reasoningEffort: null,
        sideProviderThreadId: null,
        forkedFromProviderThreadId: null,
        status: 'idle',
        turns: [],
      });
    },
    createSideChat(id, body) {
      return record('createSideChat', [id, body], {
        sideChatId: 'sc_new',
        sideChat: {
          threadId: id,
          activeSideChatId: 'sc_new',
          sideChatId: 'sc_new',
          sessions: [],
          title: body?.title || '',
          model: body?.model || null,
          reasoningEffort: body?.reasoningEffort || null,
          sideProviderThreadId: null,
          forkedFromProviderThreadId: null,
          status: 'idle',
          turns: [],
        },
      });
    },
    updateSideChat(id, sideChatId, body) {
      return record('updateSideChat', [id, sideChatId, body], {
        threadId: id,
        activeSideChatId: sideChatId,
        sideChatId,
        sessions: [],
        title: body?.title || '',
        model: body?.model || null,
        reasoningEffort: body?.reasoningEffort || null,
        sideProviderThreadId: null,
        forkedFromProviderThreadId: null,
        status: 'idle',
        turns: [],
      });
    },
    async deleteSideChat(id, sideChatId) {
      return record('deleteSideChat', [id, sideChatId], {
        threadId: id,
        activeSideChatId: 'sc_default',
        sideChatId: 'sc_default',
        sessions: [],
        title: '',
        model: null,
        reasoningEffort: null,
        sideProviderThreadId: null,
        forkedFromProviderThreadId: null,
        status: 'idle',
        turns: [],
      });
    },
    async startSideChatTurn(id, body) {
      return record('startSideChatTurn', [id, body], {
        turnId: 'sturn-1',
        sideChatId: body?.sideChatId || 'sc_default',
        sideChat: { threadId: id, activeSideChatId: body?.sideChatId || 'sc_default', sideChatId: body?.sideChatId || 'sc_default', sessions: [], turns: [] },
      });
    },
    async abortSideChatTurn(id, opts) {
      return record('abortSideChatTurn', [id, opts], { ok: true });
    },
    async resetSideChat(id, opts) {
      return record('resetSideChat', [id, opts], {
        threadId: id,
        activeSideChatId: opts?.sideChatId || 'sc_default',
        sideChatId: opts?.sideChatId || 'sc_default',
        sessions: [],
        turns: [],
      });
    },
  };
}

function sendRawHttp({ port, method = 'GET', path, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

describe('http.mjs helpers', () => {
  let tempRoot;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'codex-deck-http-helper-'));
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('findPreloadJs resolves ANTIGRAVITY_APP_DATA_DIR then HOME fallback, or empty string', () => {
    const appDataDir = join(tempRoot, 'app-data');
    const homeDir = join(tempRoot, 'home');
    const emptyHomeDir = join(tempRoot, 'empty-home');

    const primarySdk = join(appDataDir, 'lib', 'node_modules', 'sidecar_sdk');
    const fallbackSdk = join(homeDir, '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk');
    mkdirSync(primarySdk, { recursive: true });
    mkdirSync(fallbackSdk, { recursive: true });
    mkdirSync(emptyHomeDir, { recursive: true });

    writeFileSync(join(primarySdk, 'preload.js'), 'window.__FROM_APP_DATA__ = true;');
    writeFileSync(join(fallbackSdk, 'preload.js'), 'window.__FROM_HOME__ = true;');

    assert.equal(
      findPreloadJs({ ANTIGRAVITY_APP_DATA_DIR: appDataDir, HOME: homeDir }),
      'window.__FROM_APP_DATA__ = true;'
    );
    assert.equal(
      findPreloadJs({ ANTIGRAVITY_APP_DATA_DIR: join(tempRoot, 'missing'), HOME: homeDir }),
      'window.__FROM_HOME__ = true;'
    );
    assert.equal(
      findPreloadJs({ ANTIGRAVITY_APP_DATA_DIR: join(tempRoot, 'missing'), HOME: emptyHomeDir }),
      ''
    );
  });

  it('verifySidecarToken uses constant-time comparison and supports header or query token', () => {
    const expected = 'secret-token-123';
    assert.equal(verifySidecarToken({ headers: {} }, new URL('http://127.0.0.1/?token=secret-token-123'), ''), false);
    assert.equal(verifySidecarToken({ headers: {} }, new URL('http://127.0.0.1/'), expected), false);
    assert.equal(verifySidecarToken({ headers: { 'x-sidecar-token': 'short' } }, new URL('http://127.0.0.1/'), expected), false);
    assert.equal(verifySidecarToken({ headers: { 'x-sidecar-token': 'wrong-token-1234' } }, new URL('http://127.0.0.1/'), expected), false);
    assert.equal(
      verifySidecarToken(
        { headers: { 'x-sidecar-token': 'wrong-header' } },
        new URL('http://127.0.0.1/?token=secret-token-123'),
        expected
      ),
      false
    );
    assert.equal(
      verifySidecarToken({ headers: { 'x-sidecar-token': expected } }, new URL('http://127.0.0.1/'), expected),
      true
    );
    assert.equal(
      verifySidecarToken({ headers: {} }, new URL(`http://127.0.0.1/?token=${expected}`), expected),
      true
    );
  });
});

describe('HTTP + SSE sidecar server', () => {
  const TOKEN = 'test-sidecar-token-xyz';
  let tempRoot;
  let publicDir;
  let outsideDir;
  let appDataDir;
  let orchestrator;
  let bus;
  let started;

  beforeEach(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'codex-deck-http-srv-'));
    publicDir = join(tempRoot, 'public');
    outsideDir = join(tempRoot, 'outside');
    appDataDir = join(tempRoot, 'appdata');

    mkdirSync(join(publicDir, 'nested'), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(join(appDataDir, 'lib', 'node_modules', 'sidecar_sdk'), { recursive: true });

    writeFileSync(join(publicDir, 'index.html'), '<!doctype html><html><body>Codex Deck</body></html>');
    writeFileSync(join(publicDir, 'app.js'), 'console.log("app");');
    writeFileSync(join(publicDir, 'app.css'), 'body { color: inherit; }');
    writeFileSync(join(publicDir, 'logo.svg'), '<svg viewBox="0 0 10 10"></svg>');
    writeFileSync(join(publicDir, 'nested', 'mod.mjs'), 'export const ok = true;');
    writeFileSync(join(publicDir, 'secret.json'), '{"shouldNotServe":true}');

    writeFileSync(join(outsideDir, 'sidecar.json'), '{"secret":true}');
    writeFileSync(join(outsideDir, 'leak.js'), 'console.log("leak");');
    symlinkSync(join(outsideDir, 'leak.js'), join(publicDir, 'symlink-leak.js'));

    writeFileSync(
      join(appDataDir, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
      'window.__ANTIGRAVITY_PRELOAD__ = true;'
    );

    orchestrator = createMockOrchestrator();
    bus = createMockBus();
    started = await startHttpServer({
      orchestrator,
      bus,
      publicDir,
      port: 0,
      token: TOKEN,
      env: { ANTIGRAVITY_APP_DATA_DIR: appDataDir, HOME: tempRoot },
    });
  });

  afterEach(async () => {
    await started.close();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('binds strictly to 127.0.0.1 and resolves port', () => {
    const addr = started.server.address();
    assert.equal(addr.address, '127.0.0.1');
    assert.equal(addr.port, started.port);
    assert.equal(started.origin, `http://127.0.0.1:${started.port}`);
  });

  it('resolves port and token from ANTIGRAVITY_* and CODEX_DECK_* env fallbacks', async () => {
    const envServer = await startHttpServer({
      orchestrator,
      bus,
      publicDir,
      env: {
        ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
        CODEX_DECK_TOKEN: 'env-fallback-token',
      },
    });
    try {
      const addr = envServer.server.address();
      assert.equal(addr.address, '127.0.0.1');
      assert.ok(envServer.port > 0);

      const unauth = await fetch(`${envServer.origin}/api/bootstrap`);
      assert.equal(unauth.status, 401);

      const auth = await fetch(`${envServer.origin}/api/bootstrap`, {
        headers: { 'x-sidecar-token': 'env-fallback-token' },
      });
      assert.equal(auth.status, 200);
    } finally {
      await envServer.close();
    }
  });

  it('serves /, /preload.js, and allowed static assets without token while blocking traversal', async () => {
    const rootRes = await fetch(`${started.origin}/`);
    assert.equal(rootRes.status, 200);
    assert.match(rootRes.headers.get('content-type'), /text\/html/);
    assert.equal(rootRes.headers.get('cache-control'), 'no-store');
    assert.match(await rootRes.text(), /Codex Deck/);

    const preloadRes = await fetch(`${started.origin}/preload.js`);
    assert.equal(preloadRes.status, 200);
    assert.match(preloadRes.headers.get('content-type'), /application\/javascript/);
    assert.equal(preloadRes.headers.get('cache-control'), 'no-store');
    assert.equal(await preloadRes.text(), 'window.__ANTIGRAVITY_PRELOAD__ = true;');

    const jsRes = await fetch(`${started.origin}/app.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type'), /application\/javascript/);
    assert.equal(jsRes.headers.get('cache-control'), 'no-store');

    const mjsRes = await fetch(`${started.origin}/nested/mod.mjs`);
    assert.equal(mjsRes.status, 200);
    assert.match(mjsRes.headers.get('content-type'), /application\/javascript/);

    const cssRes = await fetch(`${started.origin}/app.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type'), /text\/css/);

    const svgRes = await fetch(`${started.origin}/logo.svg`);
    assert.equal(svgRes.status, 200);
    assert.match(svgRes.headers.get('content-type'), /image\/svg\+xml/);

    const disallowedExtRes = await fetch(`${started.origin}/secret.json`);
    assert.equal(disallowedExtRes.status, 404);

    // Raw HTTP path traversal (bypassing fetch client-side URL normalization)
    const rawTraversal = await sendRawHttp({
      port: started.port,
      path: '/../sidecar.json',
    });
    assert.ok(rawTraversal.status === 403 || rawTraversal.status === 404);

    const encodedTraversal = await fetch(`${started.origin}/%2e%2e/sidecar.json`);
    assert.ok(encodedTraversal.status === 403 || encodedTraversal.status === 404);

    const nestedTraversal = await sendRawHttp({
      port: started.port,
      path: '/nested/../../outside/leak.js',
    });
    assert.ok(nestedTraversal.status === 403 || nestedTraversal.status === 404);

    const symlinkRes = await fetch(`${started.origin}/symlink-leak.js`);
    assert.equal(symlinkRes.status, 403);
  });

  it('requires valid token on all /api/* endpoints', async () => {
    const noAuth = await fetch(`${started.origin}/api/bootstrap`);
    assert.equal(noAuth.status, 401);
    assert.deepEqual(await noAuth.json(), { error: 'unauthorized' });

    const wrongHeader = await fetch(`${started.origin}/api/bootstrap`, {
      headers: { 'x-sidecar-token': 'bad-token' },
    });
    assert.equal(wrongHeader.status, 401);

    const wrongQuery = await fetch(`${started.origin}/api/events?token=bad-token`);
    assert.equal(wrongQuery.status, 401);

    const postNoAuth = await fetch(`${started.origin}/api/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 'p1' }),
    });
    assert.equal(postNoAuth.status, 401);

    const okHeader = await fetch(`${started.origin}/api/bootstrap`, {
      headers: { 'x-sidecar-token': TOKEN },
    });
    assert.equal(okHeader.status, 200);

    const okQuery = await fetch(`${started.origin}/api/bootstrap?token=${encodeURIComponent(TOKEN)}`);
    assert.equal(okQuery.status, 200);
  });

  it('forwards all REST routes and SSE stream with exact params and status codes', async () => {
    const authHeaders = {
      'x-sidecar-token': TOKEN,
      'Content-Type': 'application/json',
    };

    // 1. GET /api/bootstrap
    const boot = await fetch(`${started.origin}/api/bootstrap`, { headers: authHeaders });
    assert.equal(boot.status, 200);
    assert.equal((await boot.json()).codex.mode, 'app-server');

    // 2. GET /api/events (SSE)
    const sseController = new AbortController();
    const sseRes = await fetch(`${started.origin}/api/events?token=${encodeURIComponent(TOKEN)}`, {
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type'), /text\/event-stream/);
    const reader = sseRes.body.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    assert.match(firstChunk, /event: connected/);
    bus.broadcast('thread_updated', { thread: { id: 't-sse' } });
    const secondChunk = new TextDecoder().decode((await reader.read()).value);
    assert.match(secondChunk, /event: thread_updated/);
    sseController.abort();
    await reader.cancel().catch(() => {});

    // 3. POST /api/projects -> 201
    const addProj = await fetch(`${started.origin}/api/projects`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ rootPath: '/tmp/repo', name: 'Repo' }),
    });
    assert.equal(addProj.status, 201);
    assert.equal((await addProj.json()).rootPath, '/tmp/repo');

    // 4. DELETE /api/projects/:id -> 200
    const delProj = await fetch(`${started.origin}/api/projects/proj%201`, {
      method: 'DELETE',
      headers: { 'x-sidecar-token': TOKEN },
    });
    assert.equal(delProj.status, 200);
    assert.equal((await delProj.json()).id, 'proj 1');

    // 5. POST /api/threads -> 201
    const createThread = await fetch(`${started.origin}/api/threads`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ projectId: 'proj-1', workspaceMode: 'worktree' }),
    });
    assert.equal(createThread.status, 201);

    // 6. GET /api/threads/:id -> 200
    const getThread = await fetch(`${started.origin}/api/threads/thread-1`, {
      headers: { 'x-sidecar-token': TOKEN },
    });
    assert.equal(getThread.status, 200);
    assert.equal((await getThread.json()).thread.id, 'thread-1');

    // 7. PATCH /api/threads/:id -> 200
    const patchThread = await fetch(`${started.origin}/api/threads/thread-1`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Renamed' }),
    });
    assert.equal(patchThread.status, 200);
    assert.equal((await patchThread.json()).title, 'Renamed');

    // 8. DELETE /api/threads/:id (query and body removeWorktree)
    const delQuery = await fetch(`${started.origin}/api/threads/t-q?removeWorktree=true`, {
      method: 'DELETE',
      headers: { 'x-sidecar-token': TOKEN },
    });
    assert.equal(delQuery.status, 200);
    assert.equal((await delQuery.json()).removeWorktree, true);

    const delBody = await fetch(`${started.origin}/api/threads/t-b`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ removeWorktree: true }),
    });
    assert.equal(delBody.status, 200);
    assert.equal((await delBody.json()).removeWorktree, true);

    // 9. POST /api/threads/:id/turns -> 202
    const startTurn = await fetch(`${started.origin}/api/threads/thread-1/turns`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ prompt: 'hello' }),
    });
    assert.equal(startTurn.status, 202);
    assert.equal((await startTurn.json()).turnId, 'turn-1');

    // 10. POST /api/threads/:id/steer -> 200
    const steer = await fetch(`${started.origin}/api/threads/thread-1/steer`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'focus on tests' }),
    });
    assert.equal(steer.status, 200);

    // 11. POST /api/threads/:id/abort -> 200
    const abort = await fetch(`${started.origin}/api/threads/thread-1/abort`, {
      method: 'POST',
      headers: { 'x-sidecar-token': TOKEN },
    });
    assert.equal(abort.status, 200);

    // 12. POST /api/approvals/:id -> 200
    const approval = await fetch(`${started.origin}/api/approvals/appr-9`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ decision: 'allow' }),
    });
    assert.equal(approval.status, 200);
    assert.equal((await approval.json()).approvalId, 'appr-9');

    // 13. GET /api/threads/:id/diff -> 200
    const diff = await fetch(`${started.origin}/api/threads/thread-1/diff`, {
      headers: { 'x-sidecar-token': TOKEN },
    });
    assert.equal(diff.status, 200);

    // 14. POST /api/threads/:id/worktree/merge -> 200
    const merge = await fetch(`${started.origin}/api/threads/thread-1/worktree/merge`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'patch', cleanup: false }),
    });
    assert.equal(merge.status, 200);
    assert.equal((await merge.json()).mode, 'patch');

    // 15. POST /api/threads/:id/worktree/cleanup -> 200
    const cleanup = await fetch(`${started.origin}/api/threads/thread-1/worktree/cleanup`, {
      method: 'POST',
      headers: { 'x-sidecar-token': TOKEN },
    });
    assert.equal(cleanup.status, 200);
  });

  it('serves authenticated CLI settings and native Goals routes with validation', async () => {
    const authHeaders = {
      'x-sidecar-token': TOKEN,
      'Content-Type': 'application/json',
    };

    const unauthSettings = await fetch(`${started.origin}/api/cli-settings`);
    assert.equal(unauthSettings.status, 401);

    const cliSettingsRes = await fetch(`${started.origin}/api/cli-settings`, { headers: authHeaders });
    assert.equal(cliSettingsRes.status, 200);
    const cliSettings = await cliSettingsRes.json();
    assert.equal(cliSettings.config.model, 'gpt-6.3-astra');

    const badFeature = await fetch(`${started.origin}/api/cli-settings/feature`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'goals', enabled: 'yes' }),
    });
    assert.equal(badFeature.status, 400);

    const setFeature = await fetch(`${started.origin}/api/cli-settings/feature`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'goals', enabled: true }),
    });
    assert.equal(setFeature.status, 200);
    assert.equal((await setFeature.json()).enabled, true);

    const getGoalRes = await fetch(`${started.origin}/api/threads/thread-1/goal`, { headers: authHeaders });
    assert.equal(getGoalRes.status, 200);
    assert.equal((await getGoalRes.json()).goal.objective, 'Keep green');

    const badGoal = await fetch(`${started.origin}/api/threads/thread-1/goal`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ tokenBudget: -5 }),
    });
    assert.equal(badGoal.status, 400);

    const setGoalRes = await fetch(`${started.origin}/api/threads/thread-1/goal`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ objective: 'Finish migration', tokenBudget: 2000 }),
    });
    assert.equal(setGoalRes.status, 200);
    assert.equal((await setGoalRes.json()).goal.objective, 'Finish migration');

    const delGoalRes = await fetch(`${started.origin}/api/threads/thread-1/goal`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delGoalRes.status, 200);
    assert.equal((await delGoalRes.json()).ok, true);

    // Confirm serviceTier & approvalsReviewer forward through create/update/turn routes
    const createRes = await fetch(`${started.origin}/api/threads`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ projectId: 'p1', serviceTier: 'priority', approvalsReviewer: 'auto_review' }),
    });
    assert.equal(createRes.status, 201);
    const createdBody = await createRes.json();
    assert.equal(createdBody.thread.serviceTier, 'priority');
    assert.equal(createdBody.thread.approvalsReviewer, 'auto_review');
  });

  it('validates JSON bodies (400/413) and maps orchestrator error statusCodes cleanly', async () => {
    const authHeaders = {
      'x-sidecar-token': TOKEN,
      'Content-Type': 'application/json',
    };

    // Invalid JSON -> 400
    const badJson = await fetch(`${started.origin}/api/projects`, {
      method: 'POST',
      headers: authHeaders,
      body: '{invalid-json',
    });
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).code, 'INVALID_JSON');

    // Non-object JSON -> 400
    const arrayJson = await fetch(`${started.origin}/api/projects`, {
      method: 'POST',
      headers: authHeaders,
      body: '[1,2,3]',
    });
    assert.equal(arrayJson.status, 400);

    // Oversized body (> 2 MiB) -> 413
    const bigPayload = JSON.stringify({ prompt: 'a'.repeat(2 * 1024 * 1024 + 64) });
    const tooLarge = await fetch(`${started.origin}/api/threads/t1/turns`, {
      method: 'POST',
      headers: authHeaders,
      body: bigPayload,
    });
    assert.equal(tooLarge.status, 413);
    assert.equal((await tooLarge.json()).code, 'PAYLOAD_TOO_LARGE');

    // Mapped statusCodes: 404, 409, 501
    for (const [statusCode, code, message] of [
      [404, 'THREAD_NOT_FOUND', 'Thread missing'],
      [409, 'TURN_ACTIVE', 'Turn already running'],
      [501, 'STEER_UNSUPPORTED', 'Steer not supported in fallback mode'],
    ]) {
      const err = new Error(message);
      err.statusCode = statusCode;
      err.code = code;
      orchestrator.failNext('steerTurn', err);

      const res = await fetch(`${started.origin}/api/threads/t1/steer`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'test' }),
      });
      assert.equal(res.status, statusCode);
      assert.deepEqual(await res.json(), { error: message, code });
    }

    // Unknown API route -> 404
    const unknownApi = await fetch(`${started.origin}/api/does-not-exist`, {
      headers: { 'x-sidecar-token': TOKEN },
    });
    assert.equal(unknownApi.status, 404);
  });

  it('serves authenticated GET /api/health and POST /api/system/restart (provider fallback & onRestart hook)', async () => {
    const authHeaders = { 'x-sidecar-token': TOKEN };

    const healthNoAuth = await fetch(`${started.origin}/api/health`);
    assert.equal(healthNoAuth.status, 401);

    const healthRes = await fetch(`${started.origin}/api/health`, { headers: authHeaders });
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.pid, process.pid);
    assert.equal(typeof health.startedAt, 'number');
    assert.equal(typeof health.ts, 'number');

    const restartNoAuth = await fetch(`${started.origin}/api/system/restart`, { method: 'POST' });
    assert.equal(restartNoAuth.status, 401);

    const providerRestartRes = await fetch(`${started.origin}/api/system/restart`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(providerRestartRes.status, 200);
    const providerRestartBody = await providerRestartRes.json();
    assert.equal(providerRestartBody.ok, true);
    assert.equal(providerRestartBody.mode, 'provider-restart');
    assert.equal(providerRestartBody.pid, process.pid);
    assert.ok(orchestrator.calls.some((c) => c.name === 'restartProvider'));

    let onRestartCalled = false;
    let onRestartResolve;
    const onRestartPromise = new Promise((r) => { onRestartResolve = r; });
    const hookServer = await startHttpServer({
      orchestrator,
      bus,
      publicDir,
      port: 0,
      token: TOKEN,
      onRestart: () => {
        onRestartCalled = true;
        onRestartResolve();
      },
    });
    try {
      const hookRes = await fetch(`${hookServer.origin}/api/system/restart`, {
        method: 'POST',
        headers: authHeaders,
      });
      assert.equal(hookRes.status, 200);
      const hookBody = await hookRes.json();
      assert.equal(hookBody.ok, true);
      assert.equal(hookBody.mode, 'process-restart');
      assert.equal(hookBody.pid, process.pid);
      await onRestartPromise;
      assert.equal(onRestartCalled, true);
    } finally {
      await hookServer.close();
    }
  });

  it('serves authenticated POST /api/system/open-url and rejects non-http(s) URLs', async () => {
    const opened = [];
    const openerServer = await startHttpServer({
      orchestrator,
      bus,
      publicDir,
      port: 0,
      token: TOKEN,
      openExternalUrlImpl: async (url) => {
        opened.push(url);
        return { ok: true, url };
      },
    });
    const authHeaders = {
      'x-sidecar-token': TOKEN,
      'Content-Type': 'application/json',
    };
    try {
      const unauth = await fetch(`${openerServer.origin}/api/system/open-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com' }),
      });
      assert.equal(unauth.status, 401);

      for (const badUrl of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi', '']) {
        const res = await fetch(`${openerServer.origin}/api/system/open-url`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ url: badUrl }),
        });
        assert.equal(res.status, 400, `expected 400 for ${badUrl}`);
      }
      assert.equal(opened.length, 0);

      const okRes = await fetch(`${openerServer.origin}/api/system/open-url`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ url: 'https://example.com/docs?a=1&b=2#top' }),
      });
      assert.equal(okRes.status, 200);
      assert.deepEqual(await okRes.json(), {
        ok: true,
        url: 'https://example.com/docs?a=1&b=2#top',
      });
      assert.deepEqual(opened, ['https://example.com/docs?a=1&b=2#top']);
    } finally {
      await openerServer.close();
    }
  });

  it('serves authenticated side-chat session CRUD and forwards sideChatId on legacy routes', async () => {
    const authHeaders = {
      'x-sidecar-token': TOKEN,
      'Content-Type': 'application/json',
    };

    // Unauthenticated checks
    const unauthCreate = await fetch(`${started.origin}/api/threads/t-1/side-chat/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Side A' }),
    });
    assert.equal(unauthCreate.status, 401);

    const unauthPatch = await fetch(`${started.origin}/api/threads/t-1/side-chat/sessions/sc_1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'm-1' }),
    });
    assert.equal(unauthPatch.status, 401);

    const unauthDelete = await fetch(`${started.origin}/api/threads/t-1/side-chat/sessions/sc_1`, {
      method: 'DELETE',
    });
    assert.equal(unauthDelete.status, 401);

    // GET with query sideChatId
    const getRes = await fetch(`${started.origin}/api/threads/t-1/side-chat?sideChatId=sc_2`, {
      headers: { 'x-sidecar-token': TOKEN },
    });
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.activeSideChatId, 'sc_2');
    assert.deepEqual(orchestrator.calls.at(-1), {
      name: 'getSideChat',
      args: ['t-1', { sideChatId: 'sc_2' }],
    });

    // POST /sessions -> 201
    const createRes = await fetch(`${started.origin}/api/threads/t-1/side-chat/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Alt', model: 'gpt-alt', reasoningEffort: 'high' }),
    });
    assert.equal(createRes.status, 201);
    const createBody = await createRes.json();
    assert.equal(createBody.sideChatId, 'sc_new');
    assert.deepEqual(orchestrator.calls.at(-1), {
      name: 'createSideChat',
      args: ['t-1', { title: 'Alt', model: 'gpt-alt', reasoningEffort: 'high' }],
    });

    // PATCH /sessions/:sideChatId -> 200
    const patchRes = await fetch(`${started.origin}/api/threads/t-1/side-chat/sessions/sc_new`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ model: 'gpt-v2', reasoningEffort: 'medium', select: true }),
    });
    assert.equal(patchRes.status, 200);
    assert.deepEqual(orchestrator.calls.at(-1), {
      name: 'updateSideChat',
      args: ['t-1', 'sc_new', { model: 'gpt-v2', reasoningEffort: 'medium', select: true }],
    });

    // POST /turns with sideChatId
    const turnRes = await fetch(`${started.origin}/api/threads/t-1/side-chat/turns`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ sideChatId: 'sc_new', prompt: 'hi' }),
    });
    assert.equal(turnRes.status, 202);
    assert.deepEqual(orchestrator.calls.at(-1), {
      name: 'startSideChatTurn',
      args: ['t-1', { sideChatId: 'sc_new', prompt: 'hi' }],
    });

    // POST /abort with sideChatId and without body
    const abortRes = await fetch(`${started.origin}/api/threads/t-1/side-chat/abort`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ sideChatId: 'sc_new' }),
    });
    assert.equal(abortRes.status, 200);
    assert.deepEqual(orchestrator.calls.at(-1), {
      name: 'abortSideChatTurn',
      args: ['t-1', { sideChatId: 'sc_new' }],
    });

    const abortNoBodyRes = await fetch(`${started.origin}/api/threads/t-1/side-chat/abort`, {
      method: 'POST',
      headers: { 'x-sidecar-token': TOKEN },
    });
    assert.equal(abortNoBodyRes.status, 200);
    assert.deepEqual(orchestrator.calls.at(-1), {
      name: 'abortSideChatTurn',
      args: ['t-1', { sideChatId: null }],
    });

    // POST /reset with sideChatId
    const resetRes = await fetch(`${started.origin}/api/threads/t-1/side-chat/reset`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ sideChatId: 'sc_new' }),
    });
    assert.equal(resetRes.status, 200);
    assert.deepEqual(orchestrator.calls.at(-1), {
      name: 'resetSideChat',
      args: ['t-1', { sideChatId: 'sc_new' }],
    });

    // DELETE /sessions/:sideChatId -> 200
    const deleteRes = await fetch(`${started.origin}/api/threads/t-1/side-chat/sessions/sc_new`, {
      method: 'DELETE',
      headers: { 'x-sidecar-token': TOKEN },
    });
    assert.equal(deleteRes.status, 200);
    assert.deepEqual(orchestrator.calls.at(-1), {
      name: 'deleteSideChat',
      args: ['t-1', 'sc_new'],
    });
  });
});
