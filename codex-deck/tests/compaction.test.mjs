import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  CodexAppServerAdapter,
  normalizeAppServerNotification,
} from '../sidecars/codex-deck/providers/codex-app-server.mjs';
import { createOrchestrator } from '../sidecars/codex-deck/server/orchestrator.mjs';
import { createStore } from '../sidecars/codex-deck/server/store.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'codex-deck-compact-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

function createMockBus() {
  const events = [];
  return {
    events,
    broadcast(eventName, payload) {
      events.push({ eventName, payload });
    },
    closeAll() {},
  };
}

function writeFakeCodexAppServer(dir, scriptBody) {
  const jsPath = join(dir, 'fake-codex.mjs');
  const wrapperPath = join(dir, 'fake-codex');
  writeFileSync(
    jsPath,
    `
import { createInterface } from 'node:readline';

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const rl = createInterface({ input: process.stdin });

${scriptBody}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'fake-codex/1.0', codexHome: '/tmp/.codex' } });
    return;
  }
  if (msg.method === 'initialized') return;
  if (msg.method === 'thread/resume') {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params.threadId } } });
    return;
  }
  handleMessage(msg, send);
});
`,
    'utf8'
  );
  writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, 'utf8');
  chmodSync(wrapperPath, 0o755);
  return wrapperPath;
}

function waitFor(predicate, { timeoutMs = 2000, intervalMs = 10 } = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - start >= timeoutMs) {
        return reject(new Error('waitFor timed out'));
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

describe('normalizeAppServerNotification compaction events', () => {
  it('maps contextCompaction start/completed and deduplicates legacy thread/compacted', () => {
    const ctx = {};

    const started = normalizeAppServerNotification(
      {
        method: 'item/started',
        params: {
          threadId: 'pt-1',
          item: { id: 'cmp-1', type: 'contextCompaction' },
        },
      },
      ctx
    );
    assert.equal(started.events.length, 1);
    assert.equal(started.events[0].type, 'compaction_start');
    assert.equal(started.events[0].itemId, 'cmp-1');
    assert.equal(started.events[0].trigger, 'auto');

    const completed = normalizeAppServerNotification(
      {
        method: 'item/completed',
        params: {
          threadId: 'pt-1',
          item: { id: 'cmp-1', type: 'contextCompaction', status: 'completed' },
        },
      },
      ctx
    );
    assert.equal(completed.events.length, 1);
    assert.equal(completed.events[0].type, 'compaction_end');
    assert.equal(completed.events[0].itemId, 'cmp-1');
    assert.equal(completed.events[0].status, 'completed');
    assert.deepEqual(completed.compactionDone, { status: 'completed' });
    assert.equal(ctx.compactionCompleted, true);

    const legacyDup = normalizeAppServerNotification(
      { method: 'thread/compacted', params: { threadId: 'pt-1' } },
      ctx
    );
    assert.equal(legacyDup.events.length, 0);
    assert.deepEqual(legacyDup.compactionDone, { status: 'completed' });
  });

  it('maps failed contextCompaction with object or string error', () => {
    const resObj = normalizeAppServerNotification(
      {
        method: 'item/completed',
        params: {
          item: {
            id: 'cmp-err-1',
            type: 'contextCompaction',
            status: 'failed',
            error: { message: 'token limit exceeded' },
          },
        },
      },
      {}
    );
    assert.equal(resObj.events[0].type, 'compaction_end');
    assert.equal(resObj.events[0].status, 'failed');
    assert.equal(resObj.events[0].error, 'token limit exceeded');
    assert.deepEqual(resObj.compactionDone, {
      status: 'failed',
      error: 'token limit exceeded',
    });

    const resStr = normalizeAppServerNotification(
      {
        method: 'item/completed',
        params: {
          item: {
            id: 'cmp-err-2',
            type: 'contextCompaction',
            error: 'compaction failed',
          },
        },
      },
      {}
    );
    assert.equal(resStr.events[0].status, 'failed');
    assert.equal(resStr.events[0].error, 'compaction failed');
    assert.deepEqual(resStr.compactionDone, {
      status: 'failed',
      error: 'compaction failed',
    });
  });

  it('emits legacy compaction_end when thread/compacted arrives first', () => {
    const ctx = {};
    const res = normalizeAppServerNotification(
      { method: 'thread/compacted', params: { threadId: 'pt-legacy' } },
      ctx
    );
    assert.equal(res.events.length, 1);
    assert.equal(res.events[0].type, 'compaction_end');
    assert.equal(res.events[0].status, 'completed');
    assert.equal(res.events[0].legacy, true);
    assert.deepEqual(res.compactionDone, { status: 'completed' });
    assert.equal(ctx.compactionCompleted, true);
  });
});

describe('CodexAppServerAdapter compaction lifecycle', () => {
  it('tracks manual compaction through turn/completed and forwards post-compaction global tokenUsage', async () => {
    const dir = makeTempDir();
    const binPath = writeFakeCodexAppServer(
      dir,
      `
function handleMessage(msg, send) {
  if (msg.method === 'thread/compact/start') {
    const tid = msg.params.threadId;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: 'pturn-cmp-1' } } });
    send({ jsonrpc: '2.0', method: 'item/started', params: { threadId: tid, item: { id: 'item-cmp-1', type: 'contextCompaction' } } });
    send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, item: { id: 'item-cmp-1', type: 'contextCompaction', status: 'completed' } } });
    send({
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: tid,
        tokenUsage: {
          modelContextWindow: 200000,
          total: { inputTokens: 10000, outputTokens: 2000, totalTokens: 12000 },
          last: { inputTokens: 10000, outputTokens: 2000, totalTokens: 12000 },
        },
      },
    });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: 'pturn-cmp-1', status: 'completed' } } });
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: tid,
          tokenUsage: {
            modelContextWindow: 200000,
            total: { inputTokens: 8000, outputTokens: 1000, totalTokens: 9000 },
            last: { inputTokens: 8000, outputTokens: 1000, totalTokens: 9000 },
          },
        },
      });
    }, 20);
  }
}
`
    );

    const adapter = new CodexAppServerAdapter({
      binPath,
      compactionGraceMs: 400,
      compactionTimeoutMs: 2000,
    });

    const events = [];
    const usages = [];
    const providerTurnIds = [];
    const globalNotifs = [];
    let doneResult = null;

    adapter.setGlobalNotificationHandler((notif) => globalNotifs.push(notif));

    try {
      const startRes = await adapter.compactThread({
        thread: { id: 'local-1', providerThreadId: 'pt-1', cwd: dir },
        turnId: 'turn-cmp-1',
        onProviderTurnId: (id) => providerTurnIds.push(id),
        onEvent: (ev) => events.push(ev),
        onUsage: (u) => usages.push(u),
        onDone: (r) => {
          doneResult = r;
        },
      });

      assert.equal(startRes.ok, true);
      assert.equal(startRes.providerThreadId, 'pt-1');

      await waitFor(() => doneResult !== null && globalNotifs.length === 1);
      assert.deepEqual(doneResult, { status: 'completed' });
      assert.deepEqual(providerTurnIds, ['pturn-cmp-1']);
      assert.deepEqual(
        events.map((e) => e.type),
        ['compaction_start', 'compaction_end']
      );
      assert.equal(usages.length, 1);
      assert.equal(usages[0].lastTotalTokens, 12000);
      assert.equal(usages[0].contextWindow, 200000);
      assert.equal(globalNotifs[0].method, 'thread/tokenUsage/updated');
      assert.equal(globalNotifs[0].params.threadId, 'pt-1');
      assert.equal(globalNotifs[0].params.usage.lastTotalTokens, 9000);
      assert.equal(adapter._activeTurns.size, 0);
    } finally {
      await adapter.shutdown();
    }
  });

  it('falls back to finalizing via item/completed contextCompaction when turn/completed is absent', async () => {
    const dir = makeTempDir();
    const binPath = writeFakeCodexAppServer(
      dir,
      `
function handleMessage(msg, send) {
  if (msg.method === 'thread/compact/start') {
    const tid = msg.params.threadId;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    send({ jsonrpc: '2.0', method: 'item/started', params: { threadId: tid, item: { id: 'c1', type: 'contextCompaction' } } });
    send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, item: { id: 'c1', type: 'contextCompaction', status: 'completed' } } });
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: tid,
          tokenUsage: {
            modelContextWindow: 128000,
            last: { inputTokens: 4000, outputTokens: 500, totalTokens: 4500 },
          },
        },
      });
    }, 20);
  }
}
`
    );

    const adapter = new CodexAppServerAdapter({
      binPath,
      compactionGraceMs: 80,
      compactionTimeoutMs: 2000,
    });

    const usages = [];
    const events = [];
    let doneResult = null;
    try {
      await adapter.compactThread({
        thread: { id: 'local-2', providerThreadId: 'pt-2', cwd: dir },
        onEvent: (ev) => events.push(ev),
        onUsage: (u) => usages.push(u),
        onDone: (r) => {
          doneResult = r;
        },
      });
      await waitFor(() => doneResult !== null);
      assert.deepEqual(doneResult, { status: 'completed' });
      assert.equal(usages.length, 1);
      assert.equal(usages[0].lastTotalTokens, 4500);
      assert.deepEqual(
        events.map((e) => e.type),
        ['compaction_start', 'compaction_end']
      );
    } finally {
      await adapter.shutdown();
    }
  });

  it('falls back to finalizing via legacy thread/compacted when turn/completed is absent', async () => {
    const dir = makeTempDir();
    const binPath = writeFakeCodexAppServer(
      dir,
      `
function handleMessage(msg, send) {
  if (msg.method === 'thread/compact/start') {
    const tid = msg.params.threadId;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    send({ jsonrpc: '2.0', method: 'thread/compacted', params: { threadId: tid } });
  }
}
`
    );

    const adapter = new CodexAppServerAdapter({
      binPath,
      compactionGraceMs: 50,
      compactionTimeoutMs: 2000,
    });
    const events = [];
    let doneResult = null;
    try {
      await adapter.compactThread({
        thread: { id: 'local-3', providerThreadId: 'pt-3', cwd: dir },
        onEvent: (ev) => events.push(ev),
        onDone: (r) => {
          doneResult = r;
        },
      });
      await waitFor(() => doneResult !== null);
      assert.deepEqual(doneResult, { status: 'completed' });
      assert.equal(events.length, 1);
      assert.equal(events[0].type, 'compaction_end');
      assert.equal(events[0].legacy, true);
    } finally {
      await adapter.shutdown();
    }
  });

  it('cleans up on RPC rejection, finalizes on fatal error notification, and handles timeout', async () => {
    const dir = makeTempDir();
    const binPath = writeFakeCodexAppServer(
      dir,
      `
function handleMessage(msg, send) {
  if (msg.method === 'thread/compact/start') {
    const tid = msg.params.threadId;
    if (tid === 'pt-rpc-fail') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'compact rejected' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    if (tid === 'pt-notif-err') {
      send({ jsonrpc: '2.0', method: 'error', params: { threadId: tid, error: { message: 'boom' }, willRetry: false } });
    }
  }
}
`
    );

    const adapter = new CodexAppServerAdapter({
      binPath,
      compactionGraceMs: 60,
      compactionTimeoutMs: 100,
    });
    try {
      // 1. RPC rejection cleans up _activeTurns and rethrows
      await assert.rejects(
        () => adapter.compactThread({ thread: { id: 'l-fail', providerThreadId: 'pt-rpc-fail', cwd: dir } }),
        /compact rejected/
      );
      assert.equal(adapter._activeTurns.size, 0);

      // 2. Fatal error notification finalizes as failed
      let errDone = null;
      const recordedErrors = [];
      await adapter.compactThread({
        thread: { id: 'l-err', providerThreadId: 'pt-notif-err', cwd: dir },
        onError: (e) => recordedErrors.push(e),
        onDone: (r) => {
          errDone = r;
        },
      });
      await waitFor(() => errDone !== null);
      assert.deepEqual(errDone, { status: 'failed', error: 'boom' });
      assert.deepEqual(recordedErrors, ['boom']);

      // 3. Timeout finalizes as failed
      let timeoutDone = null;
      await adapter.compactThread({
        thread: { id: 'l-timeout', providerThreadId: 'pt-timeout', cwd: dir },
        onDone: (r) => {
          timeoutDone = r;
        },
      });
      // Concurrent compaction while active must throw 409
      await assert.rejects(
        () => adapter.compactThread({ thread: { id: 'l-timeout', providerThreadId: 'pt-timeout', cwd: dir } }),
        (err) => err.statusCode === 409
      );
      await waitFor(() => timeoutDone !== null);
      assert.equal(timeoutDone.status, 'failed');
      assert.match(timeoutDone.error, /超时/);
    } finally {
      await adapter.shutdown();
    }
  });

  it('emits auto compaction_start and compaction_end during a normal turn without ending the turn', async () => {
    const dir = makeTempDir();
    const binPath = writeFakeCodexAppServer(
      dir,
      `
function handleMessage(msg, send) {
  if (msg.method === 'turn/start') {
    const tid = msg.params.threadId;
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'pturn-norm-1' } } });
    send({ jsonrpc: '2.0', method: 'item/started', params: { threadId: tid, item: { id: 'auto-1', type: 'contextCompaction' } } });
    send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, item: { id: 'auto-1', type: 'contextCompaction', status: 'completed' } } });
    setTimeout(() => {
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: tid, itemId: 'msg-1', delta: 'after compact' } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: 'pturn-norm-1', status: 'completed' } } });
    }, 80);
  }
}
`
    );

    const adapter = new CodexAppServerAdapter({
      binPath,
      compactionGraceMs: 20,
      compactionTimeoutMs: 2000,
    });
    const events = [];
    let doneResult = null;
    try {
      await adapter.startTurn({
        thread: { id: 'local-norm', providerThreadId: 'pt-norm', cwd: dir, permissionMode: 'supervised' },
        turnId: 't-norm',
        prompt: 'hello',
        onEvent: (ev) => events.push(ev),
        onDone: (r) => {
          doneResult = r;
        },
      });
      await waitFor(() => doneResult !== null);
      assert.deepEqual(doneResult, { status: 'completed' });
      assert.deepEqual(
        events.map((e) => e.type),
        ['compaction_start', 'compaction_end', 'text_delta']
      );
      assert.equal(events[0].trigger, 'auto');
      assert.equal(events[1].status, 'completed');
    } finally {
      await adapter.shutdown();
    }
  });
});

describe('orchestrator compaction lifecycle, recovery, and undo/fork safety', () => {
  function setup({ providerOverrides = {} } = {}) {
    const dataDir = makeTempDir('codex-deck-data-');
    const projDir = makeTempDir('codex-deck-proj-');
    const store = createStore({ dataDir });
    assert.equal(store.getDataDir(), dataDir);
    const bus = createMockBus();
    let globalHandler = null;
    const calls = { compact: [], revert: [], fork: [] };
    let turnSeq = 0;

    const provider = {
      id: 'codex',
      setGlobalNotificationHandler(fn) {
        globalHandler = fn;
      },
      emitGlobal(msg) {
        globalHandler?.(msg);
      },
      async getStatus() {
        return { available: true, mode: 'app-server', supportsApprovals: true, supportsSteer: true };
      },
      async listModels() {
        return [];
      },
      async startTurn({ onProviderThreadId, onProviderTurnId, onEvent, onUsage, onDone, prompt }) {
        turnSeq += 1;
        const pTurnId = `pturn_${turnSeq}`;
        onProviderThreadId?.('pthread_1');
        onProviderTurnId?.(pTurnId);
        onEvent?.({ type: 'text_delta', text: `ok:${prompt}` });
        onUsage?.({ inputTokens: 40000, outputTokens: 10000, totalTokens: 50000, lastTotalTokens: 50000, contextWindow: 200000 });
        onDone?.({ status: 'completed' });
        return { providerThreadId: 'pthread_1', providerTurnId: pTurnId };
      },
      async abortTurn() {
        return { ok: true };
      },
      async compactThread(ctx) {
        calls.compact.push(ctx);
        return { ok: true, providerThreadId: ctx.thread.providerThreadId, providerTurnId: null };
      },
      async revertThread(params) {
        calls.revert.push(params);
        return { ok: true };
      },
      async forkThread(params) {
        calls.fork.push(params);
        return { ok: true, providerThreadId: `pthread_fork_${calls.fork.length}` };
      },
      async shutdown() {},
      ...providerOverrides,
    };

    const orchestrator = createOrchestrator({ store, bus, provider, dataDir });
    return { dataDir, projDir, store, bus, provider, calls, orchestrator };
  }

  it('persists manual compaction turn, deduplicates compaction_start, updates usage/afterTokens, broadcasts SSE, and clears compacting', async () => {
    const { projDir, store, bus, calls, provider, orchestrator } = setup();
    const project = await orchestrator.addProject({ rootPath: projDir });
    const { thread } = await orchestrator.createThread({ projectId: project.id });

    // Validation before first turn (no providerThreadId)
    await assert.rejects(
      () => orchestrator.compactThread(thread.id),
      (err) => err.statusCode === 400
    );

    await orchestrator.startTurn(thread.id, { prompt: 'build context' });
    bus.events.length = 0;

    const res = await orchestrator.compactThread(thread.id);
    assert.equal(res.ok, true);
    assert.equal(res.turn.kind, 'compaction');
    assert.equal(res.turn.compaction.trigger, 'manual');
    assert.equal(res.turn.compaction.status, 'running');
    assert.equal(res.turn.compaction.beforeTokens, 50000);
    assert.equal(res.turn.compaction.contextWindow, 200000);
    assert.equal(res.thread.compacting, true);

    // While compacting, another compactThread fails with 409
    await assert.rejects(
      () => orchestrator.compactThread(thread.id),
      (err) => err.statusCode === 409
    );

    const ctx = calls.compact[0];
    // Duplicate compaction_start should be suppressed
    ctx.onEvent({ type: 'compaction_start', trigger: 'auto' });
    // Usage update mid-compaction updates afterTokens
    ctx.onUsage({ inputTokens: 12000, outputTokens: 2000, totalTokens: 14000, lastTotalTokens: 14000, contextWindow: 200000 });
    // compaction_end is enriched with manual trigger, beforeTokens, afterTokens
    ctx.onEvent({ type: 'compaction_end', status: 'completed' });
    ctx.onDone({ status: 'completed' });

    const updatedThread = store.getThread(thread.id);
    assert.equal(updatedThread.status, 'idle');
    assert.equal(updatedThread.compacting, false);

    const turns = store.getTurns(thread.id);
    assert.equal(turns.length, 2);
    const cmpTurn = turns[1];
    assert.equal(cmpTurn.kind, 'compaction');
    assert.equal(cmpTurn.status, 'completed');
    assert.equal(cmpTurn.compaction.status, 'completed');
    assert.equal(cmpTurn.compaction.beforeTokens, 50000);
    assert.equal(cmpTurn.compaction.afterTokens, 14000);
    assert.ok(cmpTurn.compaction.finishedAt > 0);
    assert.deepEqual(
      cmpTurn.events.map((e) => e.type),
      ['compaction_start', 'compaction_end']
    );
    assert.equal(cmpTurn.events[1].trigger, 'manual');
    assert.equal(cmpTurn.events[1].beforeTokens, 50000);
    assert.equal(cmpTurn.events[1].afterTokens, 14000);

    // SSE events include turn_started, turn_event, turn_updated (with kind/compaction/usage), thread_updated
    assert.ok(bus.events.some((e) => e.eventName === 'turn_started' && e.payload.turn.kind === 'compaction'));
    const turnUpdates = bus.events.filter((e) => e.eventName === 'turn_updated' && e.payload.turnId === cmpTurn.id);
    assert.ok(turnUpdates.length >= 2);
    assert.equal(turnUpdates[turnUpdates.length - 1].payload.kind, 'compaction');
    assert.equal(turnUpdates[turnUpdates.length - 1].payload.compaction.afterTokens, 14000);

    // Post-compaction global thread/tokenUsage/updated updates latest compaction turn
    provider.emitGlobal({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'pthread_1',
        usage: { inputTokens: 9000, outputTokens: 1000, totalTokens: 10000, lastTotalTokens: 10000, contextWindow: 256000 },
      },
    });
    const afterGlobal = store.getTurns(thread.id)[1];
    assert.equal(afterGlobal.usage.lastTotalTokens, 10000);
    assert.equal(afterGlobal.compaction.afterTokens, 10000);
    assert.equal(afterGlobal.compaction.contextWindow, 256000);
    assert.equal(
      bus.events.filter((e) => e.eventName === 'turn_updated' && e.payload.usage?.lastTotalTokens === 10000).length,
      1
    );

    await orchestrator.shutdown();
  });

  it('synthesizes compaction_end when provider finishes without emitting one, and handles RPC failure', async () => {
    const { projDir, store, calls, orchestrator } = setup();
    const project = await orchestrator.addProject({ rootPath: projDir });
    const { thread } = await orchestrator.createThread({ projectId: project.id });
    await orchestrator.startTurn(thread.id, { prompt: 'hello' });

    const res = await orchestrator.compactThread(thread.id);
    calls.compact[0].onDone({ status: 'completed' });
    const cmpTurn = store.getTurns(thread.id).find((t) => t.id === res.turnId);
    assert.equal(cmpTurn.events.filter((e) => e.type === 'compaction_end').length, 1);
    assert.equal(store.getThread(thread.id).compacting, false);

    // RPC rejection case
    const rejectSetup = setup({
      providerOverrides: {
        async compactThread() {
          const err = new Error('rpc boom');
          err.statusCode = 500;
          throw err;
        },
      },
    });
    const p2 = await rejectSetup.orchestrator.addProject({ rootPath: rejectSetup.projDir });
    const { thread: t2 } = await rejectSetup.orchestrator.createThread({ projectId: p2.id });
    await rejectSetup.orchestrator.startTurn(t2.id, { prompt: 'hello' });

    await assert.rejects(() => rejectSetup.orchestrator.compactThread(t2.id), /rpc boom/);
    const t2After = rejectSetup.store.getThread(t2.id);
    assert.equal(t2After.compacting, false);
    assert.equal(t2After.status, 'error');
    const failedTurn = rejectSetup.store.getTurns(t2.id)[1];
    assert.equal(failedTurn.kind, 'compaction');
    assert.equal(failedTurn.status, 'failed');
    assert.equal(failedTurn.compaction.status, 'failed');
    assert.equal(failedTurn.compaction.error, 'rpc boom');
    assert.equal(failedTurn.events.filter((e) => e.type === 'compaction_end').length, 1);

    await orchestrator.shutdown();
    await rejectSetup.orchestrator.shutdown();
  });

  it('reconciles stale compacting thread and running compaction turn on startup recovery', async () => {
    const dataDir = makeTempDir('codex-deck-recover-');
    const store = createStore({ dataDir });
    assert.equal(store.getDataDir(), dataDir);
    store.saveThread({
      id: 'th-stale',
      projectId: 'p-1',
      title: 'stale',
      cwd: dataDir,
      providerThreadId: 'pt-stale',
      status: 'idle',
      compacting: true,
      createdAt: 1,
      updatedAt: 1,
    });
    store.appendTurn('th-stale', {
      id: 't-stale-cmp',
      threadId: 'th-stale',
      kind: 'compaction',
      prompt: '',
      status: 'running',
      startedAt: 1,
      events: [{ id: 'e1', ts: 1, type: 'compaction_start', trigger: 'manual' }],
      compaction: {
        trigger: 'manual',
        status: 'running',
        beforeTokens: 1000,
        afterTokens: null,
        contextWindow: 100000,
        startedAt: 1,
        finishedAt: null,
        error: null,
      },
    });

    const bus = createMockBus();
    const orchestrator = createOrchestrator({
      store,
      bus,
      dataDir,
      provider: {
        async getStatus() {
          return { available: true, mode: 'app-server' };
        },
        async listModels() {
          return [];
        },
        async shutdown() {},
      },
    });

    const recoveredThread = store.getThread('th-stale');
    assert.equal(recoveredThread.compacting, false);
    const recoveredTurn = store.getTurns('th-stale')[0];
    assert.equal(recoveredTurn.status, 'aborted');
    assert.equal(recoveredTurn.compaction.status, 'aborted');
    assert.ok(recoveredTurn.compaction.finishedAt > 0);

    await orchestrator.shutdown();
  });

  it('keeps revertThread and forkThread safe when compaction turns are interleaved', async () => {
    const { projDir, store, calls, orchestrator } = setup();
    const project = await orchestrator.addProject({ rootPath: projDir });
    const { thread } = await orchestrator.createThread({ projectId: project.id });

    // [conv1 (pturn_1), comp1, conv2 (pturn_2), comp2]
    const conv1 = await orchestrator.startTurn(thread.id, { prompt: 'first' });
    const comp1 = await orchestrator.compactThread(thread.id);
    calls.compact[0].onDone({ status: 'completed' });
    const conv2 = await orchestrator.startTurn(thread.id, { prompt: 'second' });
    const comp2 = await orchestrator.compactThread(thread.id);
    calls.compact[1].onDone({ status: 'completed' });

    assert.equal(store.getTurns(thread.id).length, 4);

    // Fork historically at comp1 (no providerTurnId) -> falls back to conv1 (pturn_1, turnIndex 0)
    const forked = await orchestrator.forkThread(thread.id, { turnId: comp1.turnId, title: 'cmp fork' });
    assert.equal(calls.fork.length, 1);
    assert.equal(calls.fork[0].lastTurnId, 'pturn_1');
    assert.equal(calls.fork[0].turnIndex, 0);
    assert.equal(forked.turns.length, 2);

    // Revert explicit trailing comp2 (no providerTurnId, no following real turn) -> local removal only
    const revTrailing = await orchestrator.revertThread(thread.id, { turnId: comp2.turnId });
    assert.equal(calls.revert.length, 0);
    assert.equal(revTrailing.removedCount, 1);
    assert.equal(revTrailing.turns.length, 3);

    // Revert by steps: 1 on [conv1, comp1, conv2] -> reverts conv2 with providerTurnIndex 1 (not 2)
    const revStep1 = await orchestrator.revertThread(thread.id, { steps: 1 });
    assert.equal(calls.revert.length, 1);
    assert.equal(calls.revert[0].beforeTurnId, 'pturn_2');
    assert.equal(calls.revert[0].turnIndex, 1);
    assert.equal(revStep1.turns.length, 2);
    assert.equal(revStep1.turns[0].id, conv1.turnId);

    // Add conv3 and trailing comp3, then revert steps: 1 -> drops both conv3 and comp3
    const conv3 = await orchestrator.startTurn(thread.id, { prompt: 'third' });
    const comp3 = await orchestrator.compactThread(thread.id);
    calls.compact[2].onDone({ status: 'completed' });
    const revWithTrailing = await orchestrator.revertThread(thread.id, { steps: 1 });
    assert.equal(calls.revert.length, 2);
    assert.equal(calls.revert[1].beforeTurnId, 'pturn_3');
    assert.equal(calls.revert[1].turnIndex, 1);
    assert.equal(revWithTrailing.removedCount, 2);
    assert.ok(conv2.turnId && conv3.turnId && comp3.turnId);

    await orchestrator.shutdown();
  });
});
