import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createOrchestrator } from '../sidecars/codex-deck/server/orchestrator.mjs';
import { createEventBus } from '../sidecars/codex-deck/server/sse.mjs';
import { createStore } from '../sidecars/codex-deck/server/store.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'codex-deck-orch-test-') {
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
  res.headers = null;
  res.statusCode = null;
  res.writeHead = (status, headers) => {
    res.statusCode = status;
    res.headers = headers;
  };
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
  const text = chunks.join('');
  return text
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
  const approvals = new Map();
  let shutdownCalled = false;

  return {
    id: 'codex',
    active,
    approvals,
    get shutdownCalled() {
      return shutdownCalled;
    },
    async getStatus() {
      return {
        available: true,
        mode: 'app-server',
        binPath: '/usr/local/bin/codex',
        version: '0.178.0',
        codexHome: '/home/test/.codex',
        needsLogin: false,
        supportsApprovals: true,
        supportsSteer: true,
        error: null,
      };
    },
    async listModels() {
      return [
        {
          id: 'gpt-5.4',
          model: 'gpt-5.4',
          displayName: 'GPT-5.4',
          description: 'Mock model',
          isDefault: true,
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: ['low', 'medium', 'high'],
        },
      ];
    },
    async startTurn(ctx) {
      active.set(ctx.thread.id, ctx);
    },
    async steerTurn({ thread, providerTurnId, text }) {
      const ctx = active.get(thread.id);
      if (!ctx) throw new Error('No active turn');
      ctx.steered = ctx.steered || [];
      ctx.steered.push({ providerTurnId, text });
    },
    async abortTurn({ thread }) {
      const ctx = active.get(thread.id);
      if (ctx) {
        active.delete(thread.id);
        ctx.onDone({ status: 'aborted' });
      }
    },
    async respondApproval(approvalId, decision, responsePayload) {
      const entry = approvals.get(approvalId);
      if (!entry) return false;
      approvals.delete(approvalId);
      entry.decision = decision;
      entry.responsePayload = responsePayload;
      return true;
    },
    async shutdown() {
      shutdownCalled = true;
    },
    emitApproval(threadId, approvalReq) {
      const ctx = active.get(threadId);
      approvals.set(approvalReq.approvalId, { ...approvalReq, threadId });
      ctx.onApprovalRequest(approvalReq);
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('sse & orchestrator', () => {
  it('manages SSE clients, connected frame, broadcasts, and disconnect cleanup', () => {
    const bus = createEventBus({ keepaliveMs: 0 });
    const client = makeMockSseClient();
    bus.addClient(client.req, client.res);

    assert.equal(bus.clientCount(), 1);
    assert.equal(client.res.statusCode, 200);
    assert.equal(client.res.headers['Content-Type'], 'text/event-stream; charset=utf-8');

    bus.broadcast('thread_updated', { thread: { id: 't1' } });
    const frames = parseSseFrames(client.res.chunks);
    assert.equal(frames[0].event, 'connected');
    assert.equal(frames[1].event, 'thread_updated');
    assert.deepEqual(frames[1].data, { thread: { id: 't1' } });

    client.req.emit('close');
    assert.equal(bus.clientCount(), 0);

    // Dead/throwing client should be pruned on broadcast
    const badClient = makeMockSseClient();
    bus.addClient(badClient.req, badClient.res);
    badClient.res.write = () => {
      throw new Error('socket closed');
    };
    assert.equal(bus.clientCount(), 1);
    bus.broadcast('ping', { ok: true });
    assert.equal(bus.clientCount(), 0);

    bus.closeAll();
  });

  it('emits SSE keepalive comments and cleans up timers on closeAll', async () => {
    const bus = createEventBus({ keepaliveMs: 15 });
    const client = makeMockSseClient();
    bus.addClient(client.req, client.res);
    await new Promise((r) => setTimeout(r, 45));
    assert.ok(client.res.chunks.some((c) => c === ': keepalive\n\n'));
    bus.closeAll();
    assert.equal(bus.clientCount(), 0);
  });

  it('handles project CRUD, full turn streaming, concurrency 409, approvals, steer, and abort', async () => {
    const dataDir = makeTempDir('codex-deck-data-');
    const projDir = makeTempDir('codex-deck-proj-');
    const store = createStore({ dataDir });
    const bus = createEventBus({ keepaliveMs: 0 });
    const provider = createMockProvider();
    const orchestrator = createOrchestrator({ store, bus, provider, dataDir });

    const sse = makeMockSseClient();
    bus.addClient(sse.req, sse.res);

    // Reject relative and missing project paths
    await assert.rejects(
      () => orchestrator.addProject({ rootPath: 'relative/path' }),
      (err) => err.statusCode === 400
    );
    await assert.rejects(
      () => orchestrator.addProject({ rootPath: join(projDir, 'does-not-exist') }),
      (err) => err.statusCode === 400
    );

    const p1 = await orchestrator.addProject({ rootPath: projDir, name: 'My Proj' });
    const p1Dup = await orchestrator.addProject({ rootPath: `${projDir}/` });
    assert.equal(p1Dup.id, p1.id);

    const boot = await orchestrator.bootstrap();
    assert.equal(boot.projects.length, 1);
    assert.equal(boot.models.length, 1);
    assert.equal(boot.codex.available, true);

    // Create thread with initial prompt
    const created = await orchestrator.createThread({
      projectId: p1.id,
      initialPrompt: 'Explain this repository and check files',
    });
    assert.ok(created.turnId);
    assert.equal(created.thread.status, 'running');
    assert.equal(created.thread.title, 'Explain this repository and check files');

    // Concurrent turn should reject with 409
    await assert.rejects(
      () => orchestrator.startTurn(created.thread.id, { prompt: 'overlap' }),
      (err) => err.statusCode === 409
    );

    const ctx = provider.active.get(created.thread.id);
    ctx.onProviderThreadId('codex-thr-1');
    ctx.onProviderTurnId('codex-turn-1');
    ctx.onEvent({ type: 'thinking_delta', text: 'Inspecting...' });
    ctx.onEvent({ type: 'command_start', callId: 'c1', command: 'ls -la', cwd: projDir });
    ctx.onEvent({ type: 'command_output', callId: 'c1', chunk: 'README.md\n' });
    ctx.onEvent({ type: 'command_end', callId: 'c1', exitCode: 0 });
    ctx.onEvent({ type: 'text_delta', text: 'Here is the summary.' });
    ctx.onUsage({ inputTokens: 120, outputTokens: 45, cachedTokens: 20 });

    // Trigger approval request
    provider.emitApproval(created.thread.id, {
      approvalId: 'appr-1',
      kind: 'command',
      summary: 'Run npm test',
      detail: { command: 'npm test' },
    });

    let detail = orchestrator.getThreadDetail(created.thread.id);
    assert.equal(detail.thread.status, 'waiting_approval');
    assert.equal(detail.pendingApprovals.length, 1);
    assert.equal(detail.turns[0].status, 'waiting_approval');

    // Invalid approval decision & unknown approval
    await assert.rejects(
      () => orchestrator.resolveApproval('appr-1', { decision: 'maybe' }),
      (err) => err.statusCode === 400
    );
    await assert.rejects(
      () => orchestrator.resolveApproval('missing', { decision: 'allow' }),
      (err) => err.statusCode === 404
    );

    // Resolve approval with allow
    const resolved = await orchestrator.resolveApproval('appr-1', { decision: 'allow' });
    assert.deepEqual(resolved, { ok: true, approvalId: 'appr-1', decision: 'allow' });
    assert.equal(provider.approvals.size, 0);

    detail = orchestrator.getThreadDetail(created.thread.id);
    assert.equal(detail.thread.status, 'running');
    assert.equal(detail.pendingApprovals.length, 0);

    // Steer running turn
    await orchestrator.steerTurn(created.thread.id, { text: 'Focus on tests only' });
    assert.equal(ctx.steered[0].text, 'Focus on tests only');

    // Complete turn
    ctx.onDone({ status: 'completed' });
    provider.active.delete(created.thread.id);

    detail = orchestrator.getThreadDetail(created.thread.id);
    assert.equal(detail.thread.status, 'idle');
    assert.equal(detail.thread.providerThreadId, 'codex-thr-1');
    assert.equal(detail.turns[0].status, 'completed');
    assert.deepEqual(detail.turns[0].usage, {
      inputTokens: 120,
      outputTokens: 45,
      cachedTokens: 20,
    });
    assert.ok(detail.turns[0].events.some((e) => e.type === 'approval_resolved' && e.decision === 'allow'));
    assert.ok(detail.turns[0].events.some((e) => e.type === 'status' && e.message.includes('Focus on tests only')));

    // Start second turn, deny approval, then abort turn
    const turn2 = await orchestrator.startTurn(created.thread.id, { prompt: 'Second turn' });
    provider.emitApproval(created.thread.id, {
      approvalId: 'appr-2',
      kind: 'file_write',
      summary: 'Write file',
      detail: { path: 'a.txt' },
    });
    await orchestrator.resolveApproval('appr-2', { decision: 'deny' });
    await orchestrator.abortTurn(created.thread.id);

    const afterAbort = orchestrator.getThreadDetail(created.thread.id);
    assert.equal(afterAbort.thread.status, 'idle');
    assert.equal(afterAbort.turns.length, 2);
    assert.equal(afterAbort.turns[1].id, turn2.turnId);
    assert.equal(afterAbort.turns[1].status, 'aborted');

    // Update thread metadata
    const patched = orchestrator.updateThread(created.thread.id, {
      title: 'Renamed Thread',
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      permissionMode: 'workspace-write',
    });
    assert.equal(patched.title, 'Renamed Thread');
    assert.equal(patched.permissionMode, 'workspace-write');

    // Verify SSE frames emitted
    const frames = parseSseFrames(sse.res.chunks);
    const eventNames = frames.map((f) => f.event);
    for (const expected of [
      'connected',
      'project_updated',
      'thread_updated',
      'turn_started',
      'turn_event',
      'approval_requested',
      'approval_resolved',
      'turn_updated',
    ]) {
      assert.ok(eventNames.includes(expected), `Missing SSE event ${expected}`);
    }

    // Start third turn and test shutdown cleanup
    await orchestrator.startTurn(created.thread.id, { prompt: 'Shutdown turn' });
    await orchestrator.shutdown();
    assert.equal(provider.shutdownCalled, true);
    assert.equal(bus.clientCount(), 0);

    const reloaded = createStore({ dataDir });
    const reloadedTurns = reloaded.getTurns(created.thread.id);
    assert.equal(reloadedTurns[2].status, 'aborted');
    assert.equal(reloaded.getThread(created.thread.id).status, 'idle');
  });

  it('supports worktree thread creation, diff, merge with cleanup, and deleteThread', async () => {
    const dataDir = makeTempDir('codex-deck-data-wt-');
    const repoDir = makeTempDir('codex-deck-repo-wt-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: repoDir });
    writeFileSync(join(repoDir, 'app.txt'), 'v1\n', 'utf8');
    execFileSync('git', ['add', 'app.txt'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const store = createStore({ dataDir });
    const bus = createEventBus({ keepaliveMs: 0 });
    const provider = createMockProvider();
    const orchestrator = createOrchestrator({ store, bus, provider, dataDir });

    const project = await orchestrator.addProject({ rootPath: repoDir });
    assert.equal(project.isGitRepo, true);
    assert.equal(project.hasCommits, true);
    assert.equal(project.defaultBranch, 'main');
    assert.equal(project.headBranch, 'main');

    // Commitless git repo should expose hasCommits: false and headBranch
    const emptyRepoDir = makeTempDir('codex-deck-empty-git-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: emptyRepoDir });
    const emptyProject = await orchestrator.addProject({ rootPath: emptyRepoDir });
    assert.equal(emptyProject.isGitRepo, true);
    assert.equal(emptyProject.hasCommits, false);
    assert.equal(emptyProject.headBranch, 'main');
    await orchestrator.removeProject(emptyProject.id);

    const { thread } = await orchestrator.createThread({
      projectId: project.id,
      workspaceMode: 'worktree',
    });

    assert.equal(thread.workspaceMode, 'worktree');
    assert.ok(thread.worktreePath);
    assert.ok(thread.worktreeBranch.startsWith('codex-deck/'));

    writeFileSync(join(thread.worktreePath, 'app.txt'), 'v2\n', 'utf8');
    const diff = await orchestrator.getThreadDiff(thread.id);
    assert.equal(diff.summary.filesChanged, 1);

    const mergeRes = await orchestrator.mergeWorktree(thread.id, {
      mode: 'merge',
      cleanup: true,
    });
    assert.equal(mergeRes.ok, true);

    const afterCleanup = orchestrator.getThreadDetail(thread.id).thread;
    assert.equal(afterCleanup.workspaceMode, 'direct');
    assert.equal(afterCleanup.cwd, repoDir);
    assert.equal(afterCleanup.worktreePath, undefined);

    await orchestrator.deleteThread(thread.id);
    assert.throws(
      () => orchestrator.getThreadDetail(thread.id),
      (err) => err.statusCode === 404
    );

    // Test standalone cleanupWorktree and deleteThread({ removeWorktree: true }) while running
    const wt2 = await orchestrator.createThread({
      projectId: project.id,
      workspaceMode: 'worktree',
    });
    await orchestrator.cleanupWorktree(wt2.thread.id);
    const cleaned = orchestrator.getThreadDetail(wt2.thread.id).thread;
    assert.equal(cleaned.workspaceMode, 'direct');
    assert.equal(cleaned.cwd, repoDir);

    const wt3 = await orchestrator.createThread({
      projectId: project.id,
      workspaceMode: 'worktree',
      initialPrompt: 'Running worktree turn',
    });
    const wt3Path = wt3.thread.worktreePath;
    await orchestrator.deleteThread(wt3.thread.id, { removeWorktree: true });
    assert.equal(
      execFileSync('git', ['worktree', 'list'], { cwd: repoDir, encoding: 'utf8' }).includes(wt3Path),
      false
    );

    // removeProject only deletes index entry, keeping repoDir intact on disk
    await orchestrator.removeProject(project.id);
    const bootAfterRemove = await orchestrator.bootstrap();
    assert.equal(bootAfterRemove.projects.length, 0);
    assert.equal(
      execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: repoDir,
        encoding: 'utf8',
      }).trim(),
      'true'
    );

    await orchestrator.shutdown();
  });

  it('handles onError + onDone failed lifecycle and early abort before provider startTurn resolves', async () => {
    const dataDir = makeTempDir('codex-deck-data-edge-');
    const projDir = makeTempDir('codex-deck-proj-edge-');
    const store = createStore({ dataDir });
    const bus = createEventBus({ keepaliveMs: 0 });

    let releaseStart;
    const provider = {
      id: 'codex',
      async getStatus() {
        return { available: true, mode: 'app-server', supportsApprovals: true, supportsSteer: true };
      },
      async listModels() {
        return [];
      },
      async startTurn(ctx) {
        if (ctx.prompt === 'error-then-done') {
          ctx.onError('Rate limit exceeded');
          ctx.onDone({ status: 'failed' });
          return;
        }
        await new Promise((resolve) => {
          releaseStart = resolve;
        });
      },
      async abortTurn() {
        return { ok: false };
      },
      async steerTurn() {},
      async respondApproval() {
        return false;
      },
      async shutdown() {},
    };

    const orchestrator = createOrchestrator({ store, bus, provider, dataDir });
    const project = await orchestrator.addProject({ rootPath: projDir });
    const { thread } = await orchestrator.createThread({ projectId: project.id });

    await orchestrator.startTurn(thread.id, { prompt: 'error-then-done' });
    await new Promise((r) => setTimeout(r, 15));
    const errDetail = orchestrator.getThreadDetail(thread.id);
    assert.equal(errDetail.thread.status, 'error');
    assert.equal(errDetail.turns[0].status, 'failed');
    assert.equal(errDetail.turns[0].error, 'Rate limit exceeded');

    // Early abort while startTurn is still pending
    await orchestrator.startTurn(thread.id, { prompt: 'slow-start' });
    await orchestrator.abortTurn(thread.id);
    releaseStart();
    await new Promise((r) => setTimeout(r, 15));

    const abortDetail = orchestrator.getThreadDetail(thread.id);
    assert.equal(abortDetail.thread.status, 'idle');
    assert.equal(abortDetail.turns[1].status, 'aborted');

    await orchestrator.shutdown();
  });

  it('forwards structured user_input answers and masks secret answers in summary', async () => {
    const dataDir = makeTempDir('codex-deck-data-');
    const projDir = makeTempDir('codex-deck-proj-');
    const store = createStore({ dataDir });
    const bus = createEventBus({ keepaliveMs: 60000 });
    const provider = createMockProvider();
    let capturedPayload = null;
    const origRespond = provider.respondApproval.bind(provider);
    provider.respondApproval = async (approvalId, decision, responsePayload) => {
      capturedPayload = { approvalId, decision, responsePayload };
      return origRespond(approvalId, decision, responsePayload);
    };

    const orchestrator = createOrchestrator({ store, bus, provider, dataDir });
    const project = await orchestrator.addProject({ rootPath: projDir });
    const { thread } = await orchestrator.createThread({ projectId: project.id });
    const { turnId } = await orchestrator.startTurn(thread.id, { prompt: 'ask me' });

    provider.emitApproval(thread.id, {
      approvalId: 'q_req_1',
      threadId: thread.id,
      turnId,
      kind: 'user_input',
      summary: '配置确认（共 2 题）',
      detail: {
        questions: [
          { id: 'env', header: '环境', question: '选择环境', isSecret: false },
          { id: 'token', header: '密钥', question: '输入密钥', isSecret: true },
        ],
      },
    });

    assert.equal(orchestrator.getThreadDetail(thread.id).thread.status, 'waiting_approval');

    const res = await orchestrator.resolveApproval('q_req_1', {
      decision: 'submit',
      answers: { env: ['prod'], token: ['sk-top-secret'] },
    });

    assert.equal(res.ok, true);
    assert.equal(res.decision, 'allow');
    assert.equal(res.answerSummary, '环境: prod · 密钥: ••••••');
    assert.deepEqual(capturedPayload, {
      approvalId: 'q_req_1',
      decision: 'allow',
      responsePayload: { answers: { env: ['prod'], token: ['sk-top-secret'] } },
    });

    const detail = orchestrator.getThreadDetail(thread.id);
    assert.equal(detail.thread.status, 'running');
    const resolvedEv = detail.turns[0].events.find((e) => e.type === 'approval_resolved');
    assert.equal(resolvedEv?.answerSummary, '环境: prod · 密钥: ••••••');

    await orchestrator.shutdown();
  });

  it('persists turn attachments and runs concurrent ephemeral side chat turns', async () => {
    const dataDir = makeTempDir('codex-deck-data-');
    const projDir = makeTempDir('codex-deck-proj-');
    const sampleFile = join(projDir, 'notes.md');
    writeFileSync(sampleFile, '# notes\n');

    const store = createStore({ dataDir });
    const bus = createEventBus({ keepaliveMs: 60000 });
    const provider = createMockProvider();
    let capturedMainAttachments = null;
    const origStart = provider.startTurn.bind(provider);
    provider.startTurn = async (ctx) => {
      capturedMainAttachments = ctx.attachments;
      return origStart(ctx);
    };
    let capturedSideCall = null;
    provider.startSideTurn = async (ctx) => {
      capturedSideCall = ctx;
      ctx.onSideProviderThreadId?.('side_ephemeral_1');
      ctx.onEvent?.({ id: 'se1', ts: Date.now(), type: 'text_delta', text: '这是侧边回答' });
      ctx.onDone?.({ status: 'completed' });
      return { ok: true, sideProviderThreadId: 'side_ephemeral_1' };
    };
    provider.closeSideThread = async () => ({ ok: true });

    const orchestrator = createOrchestrator({ store, bus, provider, dataDir });
    const project = await orchestrator.addProject({ rootPath: projDir });
    const { thread } = await orchestrator.createThread({ projectId: project.id });

    await orchestrator.startTurn(thread.id, {
      prompt: '读一下这个文件',
      attachments: [{ path: sampleFile, name: 'notes.md', isImage: false }],
    });
    assert.equal(capturedMainAttachments.length, 1);
    assert.equal(capturedMainAttachments[0].name, 'notes.md');

    // Main thread is still running, start concurrent Side Chat turn!
    const sideRes = await orchestrator.startSideChatTurn(thread.id, { prompt: '顺便解释一下' });
    assert.ok(sideRes.turnId);
    await new Promise((r) => setTimeout(r, 20));

    const sideState = orchestrator.getSideChat(thread.id);
    assert.equal(sideState.sideProviderThreadId, 'side_ephemeral_1');
    assert.equal(sideState.status, 'idle');
    assert.equal(sideState.turns.length, 1);
    assert.equal(sideState.turns[0].events[0].text, '这是侧边回答');
    assert.equal(capturedSideCall.prompt, '顺便解释一下');

    const resetState = await orchestrator.resetSideChat(thread.id);
    assert.equal(resetState.turns.length, 0);
    assert.equal(resetState.sideProviderThreadId, null);

    provider.readExternalThread = async ({ threadId }) => ({
      id: threadId,
      agentNickname: 'Kuhn',
      model: 'dbcc/gpt-6.3-astra',
      turns: [{ id: 'st1', status: 'completed', events: [{ type: 'text_delta', text: '你好' }] }],
    });
    const subDetail = await orchestrator.getSubagentDetail('01a28926-9634-78b1-9427-9f4c8c125cb5');
    assert.equal(subDetail.agentNickname, 'Kuhn');
    assert.equal(subDetail.turns[0].events[0].text, '你好');

    // Archived threads must still be included in bootstrap() so reopening shows the archive list
    orchestrator.updateThread(thread.id, { archived: true });
    const bootWithArchived = await orchestrator.bootstrap();
    const archivedFound = bootWithArchived.threads.find((t) => t.id === thread.id);
    assert.equal(archivedFound?.archived, true);

    await orchestrator.shutdown();
  });

  it('supports multiple concurrent side chats with independent model/effort, reset, and delete', async () => {
    const dataDir = makeTempDir('codex-deck-data-sc-');
    const projDir = makeTempDir('codex-deck-proj-sc-');
    const store = createStore({ dataDir });
    const busEvents = [];
    const bus = {
      events: busEvents,
      broadcast(eventName, payload) {
        busEvents.push({ name: eventName, payload });
      },
      closeAll() {},
    };
    const provider = createMockProvider();
    const calls = [];
    const closedSideIds = [];
    const abortedSideIds = [];
    const pendingByPrompt = new Map();

    provider.startSideTurn = async (ctx) => {
      calls.push(ctx);
      const sideId = ctx.sideProviderThreadId || `side_${calls.length}`;
      ctx.onSideProviderThreadId?.(sideId);
      ctx.onProviderTurnId?.(`pturn_${calls.length}`);
      pendingByPrompt.set(ctx.prompt, ctx);
      return { ok: true, sideProviderThreadId: sideId };
    };
    provider.abortSideTurn = async ({ sideProviderThreadId }) => {
      abortedSideIds.push(sideProviderThreadId);
      return { ok: true };
    };
    provider.closeSideThread = async ({ sideProviderThreadId }) => {
      closedSideIds.push(sideProviderThreadId);
      return { ok: true };
    };

    const orchestrator = createOrchestrator({ store, bus, provider, dataDir });
    const project = await orchestrator.addProject({ rootPath: projDir });
    const { thread } = await orchestrator.createThread({
      projectId: project.id,
      model: 'main-model',
      reasoningEffort: 'low',
    });

    // Default group has 1 ready session.
    const initial = orchestrator.getSideChat(thread.id);
    assert.equal(initial.sessions.length, 1);
    const sc1Id = initial.activeSideChatId;
    assert.equal(initial.sideChatId, sc1Id);
    assert.equal(initial.model, null);
    assert.equal(initial.reasoningEffort, null);

    // Create a second session with explicit model and effort ('persistent' must sanitize to null).
    const created2 = orchestrator.createSideChat(thread.id, {
      title: 'Perf Check',
      model: 'side-model-b',
      reasoningEffort: 'persistent',
    });
    const sc2Id = created2.sideChatId;
    assert.notEqual(sc2Id, sc1Id);
    assert.equal(created2.sideChat.sessions.length, 2);
    assert.equal(created2.sideChat.activeSideChatId, sc2Id);
    assert.equal(created2.sideChat.title, 'Perf Check');
    assert.equal(created2.sideChat.model, 'side-model-b');
    assert.equal(created2.sideChat.reasoningEffort, null);

    // Update session 1 model/effort independently without switching active session.
    const updated1 = orchestrator.updateSideChat(thread.id, sc1Id, {
      model: 'side-model-a',
      reasoningEffort: 'high',
      select: false,
    });
    assert.equal(updated1.activeSideChatId, sc1Id); // preferredSideChatId mirror
    assert.equal(updated1.model, 'side-model-a');
    assert.equal(updated1.reasoningEffort, 'high');
    // Group's active session stays sc2Id.
    assert.equal(orchestrator.getSideChat(thread.id).activeSideChatId, sc2Id);

    // Update session 2 effort to 'medium'.
    orchestrator.updateSideChat(thread.id, sc2Id, { reasoningEffort: 'medium' });

    // Start BOTH side chats concurrently under the same main thread!
    const turn1 = await orchestrator.startSideChatTurn(thread.id, {
      sideChatId: sc1Id,
      prompt: 'First concurrent question with a very long title beyond twenty eight characters',
      model: 'default',
    });
    const turn2 = await orchestrator.startSideChatTurn(thread.id, {
      sideChatId: sc2Id,
      prompt: 'Second concurrent question',
    });
    assert.equal(turn1.sideChatId, sc1Id);
    assert.equal(turn2.sideChatId, sc2Id);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].model, 'side-model-a');
    assert.equal(calls[0].reasoningEffort, 'high');
    assert.equal(calls[1].model, 'side-model-b');
    assert.equal(calls[1].reasoningEffort, 'medium');

    // Same running session rejects concurrent turn with 409.
    await assert.rejects(
      () => orchestrator.startSideChatTurn(thread.id, { sideChatId: sc1Id, prompt: 'Duplicate' }),
      (err) => err.statusCode === 409
    );

    // Nonexistent explicit sideChatId rejects with 404.
    await assert.rejects(
      () => orchestrator.startSideChatTurn(thread.id, { sideChatId: 'sc_missing', prompt: 'Ghost' }),
      (err) => err.statusCode === 404
    );

    // Emit event on sc1 and finish both independently.
    const ctx1 = pendingByPrompt.get(calls[0].prompt);
    const ctx2 = pendingByPrompt.get(calls[1].prompt);
    ctx1.onEvent?.({ id: 'ev1', type: 'text_delta', text: 'Answer 1' });
    ctx2.onEvent?.({ id: 'ev2', type: 'text_delta', text: 'Answer 2' });
    ctx1.onDone?.({ status: 'completed' });
    ctx2.onDone?.({ status: 'completed' });

    const sideEvents = busEvents.filter((e) => e.name === 'side_chat_event');
    assert.equal(sideEvents.length, 2);
    assert.equal(sideEvents[0].payload.sideChatId, sc1Id);
    assert.equal(sideEvents[1].payload.sideChatId, sc2Id);

    // Reset sc1: clears turns/title/provider id, preserves id/model/effort, leaves sc2 intact!
    const afterReset = await orchestrator.resetSideChat(thread.id, { sideChatId: sc1Id });
    const sc1AfterReset = afterReset.sessions.find((s) => s.id === sc1Id);
    const sc2AfterReset = afterReset.sessions.find((s) => s.id === sc2Id);
    assert.equal(sc1AfterReset.turns.length, 0);
    assert.equal(sc1AfterReset.title, '');
    assert.equal(sc1AfterReset.sideProviderThreadId, null);
    assert.equal(sc1AfterReset.model, 'side-model-a');
    assert.equal(sc1AfterReset.reasoningEffort, 'high');
    assert.equal(sc2AfterReset.turns.length, 1);
    assert.equal(sc2AfterReset.title, 'Perf Check');
    assert.equal(sc2AfterReset.sideProviderThreadId, 'side_2');
    assert.ok(closedSideIds.includes('side_1'));

    // Switching sc1 back to inherit clears model/effort to null.
    const cleared = orchestrator.updateSideChat(thread.id, sc1Id, {
      model: 'inherit',
      reasoningEffort: '',
    });
    assert.equal(cleared.model, null);
    assert.equal(cleared.reasoningEffort, null);

    // Delete sc2 (closes side_2) and switch active back to sc1.
    const afterDelete2 = await orchestrator.deleteSideChat(thread.id, sc2Id);
    assert.equal(afterDelete2.sessions.length, 1);
    assert.equal(afterDelete2.activeSideChatId, sc1Id);
    assert.ok(closedSideIds.includes('side_2'));

    // Delete the last remaining session creates a fresh empty session.
    const afterDeleteLast = await orchestrator.deleteSideChat(thread.id, sc1Id);
    assert.equal(afterDeleteLast.sessions.length, 1);
    assert.notEqual(afterDeleteLast.activeSideChatId, sc1Id);

    // Start a turn on the remaining session, then deleteThread cleans it up.
    await orchestrator.startSideChatTurn(thread.id, { prompt: 'Temp before thread delete' });
    assert.equal(abortedSideIds.length, 0);
    await orchestrator.deleteThread(thread.id);
    assert.ok(abortedSideIds.includes('side_3'));
    assert.ok(closedSideIds.includes('side_3'));

    await orchestrator.shutdown();
  });

  it('persists providerTurnId, forks persistent branches from any turn, and reverts cleanly', async () => {
    const dataDir = makeTempDir('codex-deck-data-rf-');
    const projDir = makeTempDir('codex-deck-proj-rf-');

    const store = createStore({ dataDir });
    const busEvents = [];
    const bus = {
      events: busEvents,
      broadcast(eventName, payload) {
        busEvents.push({ eventName, payload });
      },
      closeAll() {},
    };
    const calls = { revert: [], fork: [] };
    let seq = 0;

    const provider = {
      async getStatus() {
        return { available: true, mode: 'app-server' };
      },
      async listModels() {
        return [];
      },
      async startTurn({ prompt, onProviderThreadId, onProviderTurnId, onEvent, onDone }) {
        seq += 1;
        const pTurnId = `pturn_${seq}`;
        onProviderThreadId?.('pthread_root');
        onProviderTurnId?.(pTurnId);
        onEvent?.({ type: 'text_delta', text: `回复:${prompt}` });
        onDone?.({ status: 'completed' });
        return { providerThreadId: 'pthread_root', providerTurnId: pTurnId };
      },
      async abortTurn() {
        return { ok: true };
      },
      async revertThread(params) {
        calls.revert.push(params);
        return { ok: true, providerThreadId: params.thread.providerThreadId, beforeTurnId: params.beforeTurnId };
      },
      async forkThread(params) {
        calls.fork.push(params);
        return { ok: true, providerThreadId: `pthread_fork_${calls.fork.length}`, lastTurnId: params.lastTurnId };
      },
      async shutdown() {},
    };

    const orchestrator = createOrchestrator({ store, bus, provider, dataDir });
    const project = await orchestrator.addProject({ rootPath: projDir });
    const { thread } = await orchestrator.createThread({ projectId: project.id });

    const t1 = await orchestrator.startTurn(thread.id, { prompt: '第一条指令' });
    const t2 = await orchestrator.startTurn(thread.id, { prompt: '第二条指令' });
    const t3 = await orchestrator.startTurn(thread.id, { prompt: '第三条指令' });

    const storedBefore = store.getTurns(thread.id);
    assert.equal(storedBefore.length, 3);
    assert.equal(storedBefore[0].providerTurnId, 'pturn_1');
    assert.equal(storedBefore[1].providerTurnId, 'pturn_2');
    assert.equal(storedBefore[2].providerTurnId, 'pturn_3');

    // Fork at historical turn #2 (inclusive)
    const forked = await orchestrator.forkThread(thread.id, { turnId: t2.turnId, title: '实验分支' });
    assert.equal(calls.fork.length, 1);
    assert.equal(calls.fork[0].lastTurnId, 'pturn_2');
    assert.equal(forked.thread.title, '实验分支');
    assert.equal(forked.thread.providerThreadId, 'pthread_fork_1');
    assert.equal(forked.thread.forkedFromThreadId, thread.id);
    assert.equal(forked.turns.length, 2);
    assert.equal(forked.turns[1].prompt, '第二条指令');
    assert.equal(forked.turns[1].providerTurnId, 'pturn_2');

    // Revert root thread to before turn #2 (drops turn #2 and turn #3)
    const reverted = await orchestrator.revertThread(thread.id, { turnId: t2.turnId });
    assert.equal(calls.revert.length, 1);
    assert.equal(calls.revert[0].beforeTurnId, 'pturn_2');
    assert.equal(reverted.removedCount, 2);
    assert.equal(reverted.turns.length, 1);
    assert.equal(reverted.turns[0].id, t1.turnId);
    assert.equal(reverted.revertedTurn.prompt, '第二条指令');
    assert.equal(store.getTurns(thread.id).length, 1);
    assert.ok(bus.events.some((e) => e.eventName === 'thread_reverted'));

    // Forked branch remains untouched (still 2 turns)
    assert.equal(store.getTurns(forked.thread.id).length, 2);
    assert.ok(t3.turnId);

    await orchestrator.shutdown();
  });

  it('exposes cliSettings, toggles experimental features, preserves serviceTier/approvalsReviewer, and manages Goals', async () => {
    const dataDir = makeTempDir('codex-deck-data-goal-');
    const projDir = makeTempDir('codex-deck-proj-goal-');

    const store = createStore({ dataDir });
    const busEvents = [];
    const bus = {
      events: busEvents,
      broadcast(eventName, payload) {
        busEvents.push({ eventName, payload });
      },
      closeAll() {},
    };

    let globalHandler = null;
    let goalsEnabled = false;
    let storedGoal = null;
    const capturedTurnThreads = [];

    const provider = {
      setGlobalNotificationHandler(fn) {
        globalHandler = fn;
      },
      async getStatus() {
        return { available: true, mode: 'app-server' };
      },
      async listModels() {
        return [];
      },
      async readCliSettings() {
        return {
          config: { model: 'gpt-6.3-astra', serviceTier: 'default', features: { goals: goalsEnabled } },
          permissionProfiles: [{ id: 'default', description: 'Default', allowed: true }],
          experimentalFeatures: [
            { name: 'goals', stage: 'beta', enabled: goalsEnabled, displayName: 'Goals', description: null, announcement: null },
            { name: 'locked_flag', stage: 'removed', enabled: false, displayName: 'Locked', description: null, announcement: null },
          ],
        };
      },
      async setExperimentalFeature(name, enabled) {
        if (name === 'goals') {
          goalsEnabled = enabled;
        }
        return { ok: true, name, enabled };
      },
      async ensureProviderThread() {
        return { providerThreadId: 'pt_precreated_1' };
      },
      async getThreadGoal({ providerThreadId }) {
        assert.equal(providerThreadId, 'pt_precreated_1');
        return storedGoal;
      },
      async setThreadGoal({ providerThreadId, objective, status, tokenBudget }) {
        assert.equal(providerThreadId, 'pt_precreated_1');
        storedGoal = { objective, status: status || 'active', tokenBudget: tokenBudget ?? null };
        return storedGoal;
      },
      async clearThreadGoal({ providerThreadId }) {
        assert.equal(providerThreadId, 'pt_precreated_1');
        storedGoal = null;
        return { ok: true };
      },
      async forkThread({ thread }) {
        return { ok: true, providerThreadId: `${thread.providerThreadId}_fork`, lastTurnId: null };
      },
      async startTurn({ thread, onDone }) {
        capturedTurnThreads.push(thread);
        onDone?.({ status: 'completed' });
        return { providerThreadId: thread.providerThreadId, providerTurnId: 'pt_1' };
      },
      async abortTurn() {
        return { ok: true };
      },
      async shutdown() {},
    };

    const orchestrator = createOrchestrator({ store, bus, provider, dataDir });
    const boot = await orchestrator.bootstrap();
    assert.equal(boot.cliSettings.config.model, 'gpt-6.3-astra');
    assert.equal(boot.cliSettings.permissionProfiles.length, 1);
    assert.equal(boot.cliSettings.experimentalFeatures[0].enabled, false);

    const toggled = await orchestrator.setExperimentalFeature('goals', true);
    assert.equal(toggled.ok, true);
    assert.equal(toggled.enabled, true);
    assert.equal(toggled.actualEnabled, true);
    assert.equal(toggled.applied, true);
    assert.equal(toggled.stage, 'beta');
    assert.equal(toggled.cliSettings.experimentalFeatures[0].enabled, true);
    assert.ok(busEvents.some((e) => e.eventName === 'cli_settings_updated'));

    const lockedToggle = await orchestrator.setExperimentalFeature('locked_flag', true);
    assert.equal(lockedToggle.ok, true);
    assert.equal(lockedToggle.enabled, true);
    assert.equal(lockedToggle.actualEnabled, false);
    assert.equal(lockedToggle.applied, false);
    assert.equal(lockedToggle.stage, 'removed');

    const project = await orchestrator.addProject({ rootPath: projDir });
    const { thread } = await orchestrator.createThread({
      projectId: project.id,
      serviceTier: 'priority',
      approvalsReviewer: 'auto_review',
    });
    assert.equal(thread.serviceTier, 'priority');
    assert.equal(thread.approvalsReviewer, 'auto_review');

    // Setting a goal before Turn 1 pre-creates and persists providerThreadId
    const setRes = await orchestrator.setThreadGoal(thread.id, {
      objective: 'Ship v2 cleanly',
      tokenBudget: 10000,
    });
    assert.deepEqual(setRes.goal, { objective: 'Ship v2 cleanly', status: 'active', tokenBudget: 10000 });
    assert.equal(orchestrator.getThreadDetail(thread.id).thread.providerThreadId, 'pt_precreated_1');
    assert.deepEqual(orchestrator.getThreadDetail(thread.id).goal, setRes.goal);
    assert.ok(busEvents.some((e) => e.eventName === 'thread_goal_updated' && e.payload.threadId === thread.id));

    // Fork preserves serviceTier and approvalsReviewer
    const forked = await orchestrator.forkThread(thread.id, { title: 'Goal branch' });
    assert.equal(forked.thread.serviceTier, 'priority');
    assert.equal(forked.thread.approvalsReviewer, 'auto_review');

    // Notification updates goal cache and broadcasts SSE
    globalHandler?.({
      method: 'thread/goal/updated',
      params: { threadId: 'pt_precreated_1', goal: { objective: 'Updated via CLI', status: 'paused' } },
    });
    assert.deepEqual(orchestrator.getThreadDetail(thread.id).goal, {
      objective: 'Updated via CLI',
      status: 'paused',
    });

    // Updating thread & starting turn with explicit override
    orchestrator.updateThread(thread.id, { serviceTier: 'default', approvalsReviewer: 'guardian_subagent' });
    await orchestrator.startTurn(thread.id, { prompt: 'Run', serviceTier: 'priority' });
    assert.equal(capturedTurnThreads[0].serviceTier, 'priority');
    assert.equal(capturedTurnThreads[0].approvalsReviewer, 'guardian_subagent');

    // Clear goal
    const cleared = await orchestrator.clearThreadGoal(thread.id);
    assert.deepEqual(cleared, { ok: true });
    assert.equal((await orchestrator.getThreadGoal(thread.id)).goal, null);
    assert.ok(busEvents.some((e) => e.eventName === 'thread_goal_cleared' && e.payload.threadId === thread.id));

    await orchestrator.shutdown();
  });
});
