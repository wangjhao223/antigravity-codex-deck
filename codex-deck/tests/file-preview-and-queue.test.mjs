import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  MAX_PREVIEW_BYTES,
  MAX_PREVIEW_LINES,
  parseFileTarget,
  readFilePreview,
} from '../sidecars/codex-deck/server/file-preview.mjs';
import { createOrchestrator } from '../sidecars/codex-deck/server/orchestrator.mjs';
import { createEventBus } from '../sidecars/codex-deck/server/sse.mjs';
import { createStore } from '../sidecars/codex-deck/server/store.mjs';
import { startHttpServer } from '../sidecars/codex-deck/server/http.mjs';
import { buildSelfContainedAppHtml } from '../mcp/server.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'codex-deck-fpq-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockSseClient() {
  const req = new EventEmitter();
  req.socket = { setNoDelay() {} };
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  res.chunks = [];
  res.writeHead = () => {};
  res.write = (chunk) => {
    res.chunks.push(String(chunk));
    return true;
  };
  res.end = () => {
    res.writableEnded = true;
    res.emit('close');
  };
  return { req, res };
}

function parseSseFrames(chunks) {
  return chunks
    .join('')
    .split('\n\n')
    .filter((block) => block.trim() && !block.startsWith(':'))
    .map((block) => {
      const lines = block.split('\n');
      let event = 'message';
      let data = '';
      for (const line of lines) {
        if (line.startsWith('event: ')) event = line.slice(7);
        if (line.startsWith('data: ')) data = line.slice(6);
      }
      return { event, data: data ? JSON.parse(data) : null };
    });
}

function createMockProvider() {
  const active = new Map();
  const startedHistory = [];
  const steeredHistory = [];
  return {
    id: 'codex',
    active,
    startedHistory,
    steeredHistory,
    async getStatus() {
      return { available: true, mode: 'app-server', supportsSteer: true };
    },
    async listModels() {
      return [{ id: 'gpt-5.4', model: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true }];
    },
    async startTurn(ctx) {
      active.set(ctx.thread.id, ctx);
      startedHistory.push({
        threadId: ctx.thread.id,
        turnId: ctx.turnId,
        prompt: ctx.prompt,
        model: ctx.thread.model,
        reasoningEffort: ctx.thread.reasoningEffort,
      });
    },
    async steerTurn({ thread, providerTurnId, text }) {
      const ctx = active.get(thread.id);
      if (!ctx) throw new Error('No active turn');
      steeredHistory.push({ threadId: thread.id, providerTurnId, text });
    },
    async abortTurn({ thread }) {
      const ctx = active.get(thread.id);
      if (ctx) {
        active.delete(thread.id);
        ctx.onDone({ status: 'aborted' });
      }
    },
    async respondApproval() {
      return false;
    },
    async shutdown() {},
  };
}

async function flushMicrotasks(ticks = 5) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('parseFileTarget', () => {
  it('parses line, range, column, hash fragments, Windows paths, and plain paths', () => {
    assert.deepEqual(parseFileTarget('src/app.js:12'), {
      filePath: 'src/app.js',
      line: 12,
      endLine: null,
    });
    assert.deepEqual(parseFileTarget('src/app.js:12-45'), {
      filePath: 'src/app.js',
      line: 12,
      endLine: 45,
    });
    assert.deepEqual(parseFileTarget('src/app.js:45-12'), {
      filePath: 'src/app.js',
      line: 12,
      endLine: 45,
    });
    assert.deepEqual(parseFileTarget('src/app.js:12:4'), {
      filePath: 'src/app.js',
      line: 12,
      endLine: null,
    });
    assert.deepEqual(parseFileTarget('src/app.js#L10'), {
      filePath: 'src/app.js',
      line: 10,
      endLine: null,
    });
    assert.deepEqual(parseFileTarget('src/app.js#L10-L20'), {
      filePath: 'src/app.js',
      line: 10,
      endLine: 20,
    });
    assert.deepEqual(parseFileTarget('C:\\repo\\src\\index.ts'), {
      filePath: 'C:\\repo\\src\\index.ts',
      line: null,
      endLine: null,
    });
    assert.deepEqual(parseFileTarget('C:\\repo\\src\\index.ts:15'), {
      filePath: 'C:\\repo\\src\\index.ts',
      line: 15,
      endLine: null,
    });
    assert.deepEqual(parseFileTarget('C:\\repo\\src\\index.ts:15-30'), {
      filePath: 'C:\\repo\\src\\index.ts',
      line: 15,
      endLine: 30,
    });
    assert.deepEqual(parseFileTarget('C:\\repo\\src\\index.ts:15:8'), {
      filePath: 'C:\\repo\\src\\index.ts',
      line: 15,
      endLine: null,
    });
    assert.deepEqual(parseFileTarget('C:/repo/src/index.ts#L10-L20'), {
      filePath: 'C:/repo/src/index.ts',
      line: 10,
      endLine: 20,
    });
    assert.deepEqual(parseFileTarget('/home/user/a.mjs'), {
      filePath: '/home/user/a.mjs',
      line: null,
      endLine: null,
    });
  });
});

describe('readFilePreview', () => {
  it('resolves relative paths against cwd with projectRoot fallback and echoes line range', () => {
    const rootDir = makeTempDir('cd-fp-root-');
    const subDir = join(rootDir, 'sub');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, 'hello.ts'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n', 'utf8');
    writeFileSync(join(rootDir, 'root-only.md'), '# Hello\n', 'utf8');
    writeFileSync(join(rootDir, 'space file.js'), 'export const ok = true;\n', 'utf8');

    const res1 = readFilePreview({ path: 'hello.ts:2-3', cwd: subDir, projectRoot: rootDir });
    assert.equal(res1.ok, true);
    assert.equal(res1.relativePath, 'hello.ts');
    assert.equal(res1.name, 'hello.ts');
    assert.equal(res1.language, 'ts');
    assert.equal(res1.line, 2);
    assert.equal(res1.endLine, 3);
    assert.equal(res1.totalLines, 4);
    assert.equal(res1.truncated, false);
    assert.match(res1.content, /const b = 2;/);

    const res2 = readFilePreview({ path: 'root-only.md#L1', cwd: subDir, projectRoot: rootDir });
    assert.equal(res2.ok, true);
    assert.equal(res2.relativePath, '');
    assert.equal(res2.language, 'md');
    assert.equal(res2.line, 1);
    assert.equal(res2.endLine, null);

    const fileUrl = `file://${encodeURI(join(rootDir, 'space file.js'))}#L1`;
    const res3 = readFilePreview({ path: fileUrl, cwd: rootDir });
    assert.equal(res3.ok, true);
    assert.equal(res3.name, 'space file.js');
    assert.equal(res3.language, 'js');
    assert.equal(res3.line, 1);
  });

  it('blocks sensitive credential/key files with 403 and allows .env.example templates', () => {
    const dir = makeTempDir('cd-fp-sec-');
    const blockedNames = [
      '.env',
      '.env.local',
      '.env.production',
      'api_keys.env',
      'auth.json',
      'id_rsa',
      'id_ed25519',
      'id_ecdsa',
      'cert.pem',
      'private.key',
      'keystore.p12',
      'bundle.pfx',
    ];
    for (const name of blockedNames) {
      writeFileSync(join(dir, name), 'SECRET=1\n', 'utf8');
      assert.throws(
        () => readFilePreview({ path: name, cwd: dir }),
        (err) => err.statusCode === 403 && err.code === 'SENSITIVE_FILE_BLOCKED',
        `Expected ${name} to be blocked`
      );
    }

    const linkPath = join(dir, 'innocent.txt');
    symlinkSync(join(dir, '.env'), linkPath);
    assert.throws(
      () => readFilePreview({ path: linkPath, cwd: dir }),
      (err) => err.statusCode === 403 && err.code === 'SENSITIVE_FILE_BLOCKED'
    );

    for (const allowed of ['.env.example', '.env.sample', '.env.template']) {
      writeFileSync(join(dir, allowed), 'PORT=3000\n', 'utf8');
      const res = readFilePreview({ path: allowed, cwd: dir });
      assert.equal(res.ok, true);
      assert.equal(res.name, allowed);
    }
  });

  it('returns 400 for directories, 404 for missing files, and 415 for binary files', () => {
    const dir = makeTempDir('cd-fp-bin-');
    const nested = join(dir, 'nested');
    mkdirSync(nested);

    assert.throws(
      () => readFilePreview({ path: nested }),
      (err) => err.statusCode === 400 && err.code === 'NOT_A_FILE'
    );
    assert.throws(
      () => readFilePreview({ path: 'missing.js', cwd: dir }),
      (err) => err.statusCode === 404 && err.code === 'FILE_NOT_FOUND'
    );

    writeFileSync(join(dir, 'image.png'), Buffer.from('not really png bytes'));
    assert.throws(
      () => readFilePreview({ path: 'image.png', cwd: dir }),
      (err) => err.statusCode === 415 && err.code === 'BINARY_FILE_UNSUPPORTED'
    );

    writeFileSync(join(dir, 'nul.txt'), Buffer.from([0x68, 0x69, 0x00, 0x21]));
    assert.throws(
      () => readFilePreview({ path: 'nul.txt', cwd: dir }),
      (err) => err.statusCode === 415 && err.code === 'BINARY_FILE_UNSUPPORTED'
    );
  });

  it('truncates files exceeding byte limit or line limit', () => {
    const dir = makeTempDir('cd-fp-big-');
    const bigBytes = MAX_PREVIEW_BYTES + 2048;
    writeFileSync(join(dir, 'big.txt'), 'a'.repeat(bigBytes), 'utf8');
    const resBytes = readFilePreview({ path: 'big.txt', cwd: dir });
    assert.equal(resBytes.ok, true);
    assert.equal(resBytes.truncated, true);
    assert.equal(resBytes.byteSize, bigBytes);
    assert.ok(Buffer.byteLength(resBytes.content, 'utf8') <= MAX_PREVIEW_BYTES);

    const manyLinesCount = MAX_PREVIEW_LINES + 500;
    const manyLines = Array.from({ length: manyLinesCount }, (_, i) => `line-${i + 1}`).join('\n');
    writeFileSync(join(dir, 'lines.txt'), manyLines, 'utf8');
    const resLines = readFilePreview({ path: 'lines.txt', cwd: dir });
    assert.equal(resLines.ok, true);
    assert.equal(resLines.truncated, true);
    assert.equal(resLines.totalLines, manyLinesCount);
    assert.equal(resLines.content.split('\n').length, MAX_PREVIEW_LINES);
  });
});

describe('orchestrator thread queue', () => {
  async function setup() {
    const dataDir = makeTempDir('cd-q-data-');
    const projectDir = makeTempDir('cd-q-proj-');
    writeFileSync(join(projectDir, 'demo.js'), 'console.log(1);\n', 'utf8');
    const store = createStore({ dataDir });
    const bus = createEventBus({ keepaliveMs: 0 });
    const provider = createMockProvider();
    const orchestrator = createOrchestrator({ store, bus, provider, dataDir });
    const project = await orchestrator.addProject({ rootPath: projectDir, name: 'Demo' });
    const { thread } = await orchestrator.createThread({ projectId: project.id, workspaceMode: 'direct' });
    const sse = makeMockSseClient();
    bus.addClient(sse.req, sse.res);
    return { projectDir, store, bus, provider, orchestrator, project, thread, sse };
  }

  it('starts immediately when idle, queues while running, emits updates, deletes, and auto-dequeues on completed', async () => {
    const { provider, orchestrator, thread, sse } = await setup();

    const first = await orchestrator.enqueueTurn(thread.id, { prompt: 'First turn' });
    assert.equal(first.startedImmediately, true);
    assert.deepEqual(first.queue, []);
    assert.equal(provider.startedHistory.length, 1);
    assert.equal(provider.startedHistory[0].prompt, 'First turn');

    const q1 = await orchestrator.enqueueTurn(thread.id, { prompt: 'Second turn', model: 'gpt-5.4-mini' });
    const q2 = await orchestrator.enqueueTurn(thread.id, { prompt: 'Drop me' });
    const q3 = await orchestrator.enqueueTurn(thread.id, { prompt: 'Third turn' });
    assert.equal(q1.startedImmediately, undefined);
    assert.equal(q3.queue.length, 3);
    assert.equal(orchestrator.getThreadDetail(thread.id).queue.length, 3);

    // Ensure deep copy returned by getThreadQueue
    const fetched = orchestrator.getThreadQueue(thread.id);
    fetched.queue[0].prompt = 'MUTATED';
    assert.equal(orchestrator.getThreadQueue(thread.id).queue[0].prompt, 'Second turn');

    const removed = orchestrator.removeQueuedTurn(thread.id, q2.item.id);
    assert.equal(removed.removed, true);
    assert.equal(removed.queue.length, 2);
    assert.deepEqual(removed.queue.map((x) => x.prompt), ['Second turn', 'Third turn']);

    // Complete first turn -> Second turn auto-starts
    const ctx1 = provider.active.get(thread.id);
    provider.active.delete(thread.id);
    ctx1.onDone({ status: 'completed' });
    await flushMicrotasks();

    assert.equal(provider.startedHistory.length, 2);
    assert.equal(provider.startedHistory[1].prompt, 'Second turn');
    assert.equal(provider.startedHistory[1].model, 'gpt-5.4-mini');
    assert.deepEqual(orchestrator.getThreadQueue(thread.id).queue.map((x) => x.prompt), ['Third turn']);

    // Complete second turn -> Third turn auto-starts
    const ctx2 = provider.active.get(thread.id);
    provider.active.delete(thread.id);
    ctx2.onDone({ status: 'completed' });
    await flushMicrotasks();

    assert.equal(provider.startedHistory.length, 3);
    assert.equal(provider.startedHistory[2].prompt, 'Third turn');
    assert.equal(orchestrator.getThreadQueue(thread.id).queue.length, 0);

    const queueEvents = parseSseFrames(sse.res.chunks).filter((f) => f.event === 'thread_queue_updated');
    assert.ok(queueEvents.length >= 6);
  });

  it('retains queue on failed/aborted turns and supports steerQueuedTurn while running or idle', async () => {
    const { provider, orchestrator, thread } = await setup();

    await orchestrator.startTurn(thread.id, { prompt: 'Will fail' });
    const steerItem = await orchestrator.enqueueTurn(thread.id, { prompt: 'Steer now' });
    const laterItem = await orchestrator.enqueueTurn(thread.id, { prompt: 'After failure' });

    const steered = await orchestrator.steerQueuedTurn(thread.id, steerItem.item.id);
    assert.equal(steered.steered, true);
    assert.equal(provider.steeredHistory.length, 1);
    assert.equal(provider.steeredHistory[0].text, 'Steer now');
    assert.equal(orchestrator.getThreadQueue(thread.id).queue.length, 1);

    // Fail the active turn -> remaining item MUST stay in queue
    const ctxFail = provider.active.get(thread.id);
    provider.active.delete(thread.id);
    ctxFail.onDone({ status: 'failed', error: 'boom' });
    await flushMicrotasks();
    assert.equal(provider.startedHistory.length, 1);
    assert.equal(orchestrator.getThreadQueue(thread.id).queue.length, 1);

    // Manually steer/send remaining item while idle -> starts it
    const started = await orchestrator.steerQueuedTurn(thread.id, laterItem.item.id);
    assert.equal(started.started, true);
    assert.equal(provider.startedHistory.length, 2);
    assert.equal(provider.startedHistory[1].prompt, 'After failure');
    assert.equal(orchestrator.getThreadQueue(thread.id).queue.length, 0);

    // Abort while another item is queued -> queue MUST be retained
    await orchestrator.enqueueTurn(thread.id, { prompt: 'Keep on abort' });
    await orchestrator.abortTurn(thread.id);
    await flushMicrotasks();
    assert.equal(provider.startedHistory.length, 2);
    assert.equal(orchestrator.getThreadQueue(thread.id).queue.length, 1);

    // Delete thread cleans up queue
    await orchestrator.deleteThread(thread.id);
    assert.throws(() => orchestrator.getThreadQueue(thread.id), (err) => err.statusCode === 404);
  });

  it('serves /api/files/read and /api/threads/:id/queue* endpoints', async () => {
    const { bus, orchestrator, thread } = await setup();
    const publicDir = makeTempDir('cd-q-pub-');
    writeFileSync(join(publicDir, 'index.html'), '<html></html>');
    const token = 'test-token';
    const srv = await startHttpServer({ orchestrator, bus, publicDir, port: 0, token });
    const headers = { 'x-sidecar-token': token, 'Content-Type': 'application/json' };

    try {
      const readRes = await fetch(
        `${srv.origin}/api/files/read?path=${encodeURIComponent('demo.js:1')}&threadId=${encodeURIComponent(thread.id)}`,
        { headers }
      );
      assert.equal(readRes.status, 200);
      const readJson = await readRes.json();
      assert.equal(readJson.ok, true);
      assert.equal(readJson.name, 'demo.js');
      assert.equal(readJson.relativePath, 'demo.js');
      assert.equal(readJson.line, 1);

      const post1 = await fetch(`${srv.origin}/api/threads/${thread.id}/queue`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ prompt: 'Run 1' }),
      });
      assert.equal(post1.status, 201);
      const p1 = await post1.json();
      assert.equal(p1.startedImmediately, true);

      const post2 = await fetch(`${srv.origin}/api/threads/${thread.id}/queue`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ prompt: 'Run 2' }),
      });
      assert.equal(post2.status, 201);
      const p2 = await post2.json();
      assert.equal(p2.queue.length, 1);

      const getQ = await fetch(`${srv.origin}/api/threads/${thread.id}/queue`, { headers });
      assert.equal(getQ.status, 200);
      const gq = await getQ.json();
      assert.equal(gq.queue.length, 1);

      const delQ = await fetch(`${srv.origin}/api/threads/${thread.id}/queue/${p2.item.id}`, {
        method: 'DELETE',
        headers,
      });
      assert.equal(delQ.status, 200);
      const dq = await delQ.json();
      assert.equal(dq.removed, true);
      assert.equal(dq.queue.length, 0);

      const post3 = await fetch(`${srv.origin}/api/threads/${thread.id}/queue`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ prompt: 'Steer via http' }),
      });
      const p3 = await post3.json();
      const steerRes = await fetch(
        `${srv.origin}/api/threads/${thread.id}/queue/${p3.item.id}/steer`,
        { method: 'POST', headers }
      );
      assert.equal(steerRes.status, 200);
      const sj = await steerRes.json();
      assert.equal(sj.steered, true);
    } finally {
      await srv.close();
    }
  });
});

describe('MCP App openFile bridge', () => {
  it('exposes openFile calling com.google.antigravity/toggle-aux-pane with graceful error fallback', () => {
    const html = buildSelfContainedAppHtml();
    assert.ok(html.includes('openFile:'), 'window.sidecar must expose openFile');
    assert.ok(
      html.includes('com.google.antigravity/toggle-aux-pane'),
      'openFile must invoke com.google.antigravity/toggle-aux-pane'
    );
    assert.ok(html.includes("tabType: 'fileView'"), 'openFile must request tabType fileView');
    assert.ok(html.includes("reason: 'host_declined'"), 'openFile must handle host isError response');
  });
});
