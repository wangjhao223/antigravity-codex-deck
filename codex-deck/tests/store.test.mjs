import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createStore, getDefaultDataDir } from '../sidecars/codex-deck/server/store.mjs';

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'codex-deck-store-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('store', () => {
  it('computes default data dir from env or homedir', () => {
    assert.equal(
      getDefaultDataDir({}),
      join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'codex-deck')
    );
    assert.equal(
      getDefaultDataDir({ ANTIGRAVITY_APP_DATA_DIR: '/tmp/custom-agy' }),
      join('/tmp/custom-agy', 'plugin_data', 'codex-deck')
    );
  });

  it('persists projects, threads, and turns atomically across reloads', () => {
    const dataDir = makeTempDir();
    const store = createStore({ dataDir });
    assert.equal(store.getDataDir(), dataDir);

    const p1 = store.addProject({
      id: 'proj-1',
      name: 'Repo One',
      rootPath: '/tmp/repo-one',
      isGitRepo: true,
      defaultBranch: 'main',
      createdAt: 1000,
      lastUsedAt: 1000,
    });
    const p2 = store.addProject({
      id: 'proj-2',
      name: 'Repo Two',
      rootPath: '/tmp/repo-two',
      isGitRepo: false,
      createdAt: 2000,
      lastUsedAt: 2000,
    });

    assert.equal(p1.name, 'Repo One');
    assert.equal(p2.name, 'Repo Two');
    assert.deepEqual(
      store.listProjects().map((p) => p.id),
      ['proj-2', 'proj-1']
    );

    const touched = store.touchProject('proj-1');
    assert.ok(touched.lastUsedAt >= 2000);

    const t1 = store.saveThread({
      id: 'thread-1',
      projectId: 'proj-1',
      title: 'First Thread',
      providerId: 'codex',
      model: 'default',
      reasoningEffort: '',
      permissionMode: 'supervised',
      workspaceMode: 'direct',
      cwd: '/tmp/repo-one',
      status: 'idle',
      archived: false,
      createdAt: 1000,
      updatedAt: 1500,
    });
    const t2 = store.saveThread({
      id: 'thread-2',
      projectId: 'proj-1',
      title: 'Archived Thread',
      providerId: 'codex',
      model: 'default',
      reasoningEffort: '',
      permissionMode: 'supervised',
      workspaceMode: 'direct',
      cwd: '/tmp/repo-one',
      status: 'idle',
      archived: true,
      createdAt: 1200,
      updatedAt: 2000,
    });

    assert.equal(t1.id, 'thread-1');
    assert.equal(t2.archived, true);
    assert.deepEqual(
      store.listThreads({ projectId: 'proj-1' }).map((t) => t.id),
      ['thread-1']
    );
    assert.deepEqual(
      store.listThreads({ projectId: 'proj-1', includeArchived: true }).map((t) => t.id),
      ['thread-2', 'thread-1']
    );

    store.appendTurn('thread-1', {
      id: 'turn-1',
      threadId: 'thread-1',
      prompt: 'hello',
      status: 'running',
      startedAt: 3000,
      events: [],
    });

    // Deferred update visible immediately in memory and persisted on flushAll
    store.updateTurn(
      'thread-1',
      'turn-1',
      (turn) => {
        turn.events.push({ id: 'ev-1', ts: 3001, type: 'text_delta', text: 'hi' });
      },
      { defer: true }
    );
    store.flushAll();

    // Update with immediate flush and returning object style
    store.updateTurn('thread-1', 'turn-1', (turn) => ({
      ...turn,
      status: 'completed',
      finishedAt: 3100,
    }));

    // Ensure no leftover temp files exist
    const rootFiles = readdirSync(dataDir);
    assert.equal(rootFiles.some((f) => f.includes('.tmp-')), false);
    const threadFiles = readdirSync(join(dataDir, 'threads'));
    assert.equal(threadFiles.some((f) => f.includes('.tmp-')), false);

    // Reload into a brand new store instance
    const reloaded = createStore({ dataDir });
    assert.equal(reloaded.getProject('proj-1').name, 'Repo One');
    assert.equal(reloaded.getThread('thread-1').title, 'First Thread');
    const turns = reloaded.getTurns('thread-1');
    assert.equal(turns.length, 1);
    assert.equal(turns[0].status, 'completed');
    assert.equal(turns[0].events.length, 1);
    assert.equal(turns[0].events[0].text, 'hi');

    // Delete thread cleans up turns file and project removal updates index
    assert.equal(reloaded.deleteThread('thread-1'), true);
    assert.equal(existsSync(join(dataDir, 'threads', 'thread-1.json')), false);
    assert.equal(reloaded.removeProject('proj-2'), true);
    assert.equal(reloaded.getProject('proj-2'), null);
  });

  it('reconciles unclean running and waiting_approval states on startup', () => {
    const dataDir = makeTempDir();
    const initial = createStore({ dataDir });

    initial.saveThread({
      id: 't-running',
      projectId: 'p1',
      title: 'Crashed Running',
      providerId: 'codex',
      model: 'default',
      reasoningEffort: '',
      permissionMode: 'supervised',
      workspaceMode: 'direct',
      cwd: '/tmp',
      status: 'running',
      archived: false,
      createdAt: 100,
      updatedAt: 100,
    });
    initial.saveTurns('t-running', [
      {
        id: 'turn-ok',
        threadId: 't-running',
        prompt: 'first',
        status: 'completed',
        startedAt: 100,
        finishedAt: 110,
        events: [],
      },
      {
        id: 'turn-crashed',
        threadId: 't-running',
        prompt: 'second',
        status: 'running',
        startedAt: 200,
        events: [],
      },
    ]);

    initial.saveThread({
      id: 't-waiting',
      projectId: 'p1',
      title: 'Crashed Waiting',
      providerId: 'codex',
      model: 'default',
      reasoningEffort: '',
      permissionMode: 'supervised',
      workspaceMode: 'direct',
      cwd: '/tmp',
      status: 'waiting_approval',
      archived: false,
      createdAt: 300,
      updatedAt: 300,
    });
    initial.appendTurn('t-waiting', {
      id: 'turn-wait',
      threadId: 't-waiting',
      prompt: 'need approve',
      status: 'waiting_approval',
      startedAt: 300,
      events: [],
    });

    // Simulate unclean restart by opening a fresh store
    const recovered = createStore({ dataDir });

    const rThread = recovered.getThread('t-running');
    assert.equal(rThread.status, 'idle');
    const rTurns = recovered.getTurns('t-running');
    assert.equal(rTurns[0].status, 'completed');
    assert.equal(rTurns[1].status, 'failed');
    assert.equal(rTurns[1].error, 'Sidecar restarted while turn was in progress');
    assert.ok(typeof rTurns[1].finishedAt === 'number');

    const wThread = recovered.getThread('t-waiting');
    assert.equal(wThread.status, 'idle');
    const wTurns = recovered.getTurns('t-waiting');
    assert.equal(wTurns[0].status, 'failed');
    assert.equal(wTurns[0].error, 'Sidecar restarted while turn was in progress');

    // Verify reconciliation was persisted to disk
    const thirdRead = createStore({ dataDir });
    assert.equal(thirdRead.getThread('t-running').status, 'idle');
    assert.equal(thirdRead.getTurns('t-running')[1].status, 'failed');
  });

  it('accepts string dataDir defensively without falling back to default user dir', () => {
    const dataDir = makeTempDir();
    const store = createStore(dataDir);
    assert.equal(store.getDataDir(), dataDir);
  });

  it('rejects path-traversal thread IDs', () => {
    const dataDir = makeTempDir();
    const store = createStore({ dataDir });
    assert.throws(() => store.getTurns('../escape'), /Invalid threadId/);
  });
});
