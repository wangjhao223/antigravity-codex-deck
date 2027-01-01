import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

const DEFAULT_INDEX = () => ({
  version: 1,
  projects: [],
  threads: [],
});

const UNCLEAN_STATUSES = new Set(['running', 'waiting_approval']);
const CRASH_ERROR_MESSAGE = 'Sidecar restarted while turn was in progress';

export function getDefaultDataDir(env = process.env) {
  const baseDir = env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
  return join(baseDir, 'plugin_data', 'codex-deck');
}

function clone(value) {
  return structuredClone(value);
}

function atomicWriteJsonSync(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.${basename(filePath)}.tmp-${process.pid}-${randomUUID()}`);
  try {
    writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors after primary failure.
    }
    throw err;
  }
}

function readJsonFileSync(filePath, fallback) {
  if (!existsSync(filePath)) return fallback();
  const raw = readFileSync(filePath, 'utf8');
  if (!raw.trim()) return fallback();
  return JSON.parse(raw);
}

function safeThreadFilePath(threadsDir, threadId) {
  if (typeof threadId !== 'string' || !threadId || threadId.includes('\0')) {
    throw new Error('Invalid threadId');
  }
  const resolvedDir = resolve(threadsDir);
  const target = resolve(resolvedDir, `${threadId}.json`);
  if (dirname(target) !== resolvedDir || !target.startsWith(resolvedDir + sep)) {
    throw new Error(`Invalid threadId path: ${threadId}`);
  }
  return target;
}

export function createStore(options = {}) {
  const dataDir =
    typeof options === 'string' && options.trim()
      ? options.trim()
      : options?.dataDir || getDefaultDataDir();
  const resolvedDataDir = resolve(dataDir);
  const indexPath = join(resolvedDataDir, 'index.json');
  const threadsDir = join(resolvedDataDir, 'threads');

  mkdirSync(resolvedDataDir, { recursive: true });
  mkdirSync(threadsDir, { recursive: true });

  const loaded = readJsonFileSync(indexPath, DEFAULT_INDEX);
  const index = {
    version: typeof loaded.version === 'number' ? loaded.version : 1,
    projects: Array.isArray(loaded.projects) ? loaded.projects : [],
    threads: Array.isArray(loaded.threads) ? loaded.threads : [],
  };

  // In-memory cache of turns per threadId and deferred dirty tracking.
  const turnsCache = new Map();
  const dirtyTurns = new Set();
  let indexDirty = false;
  let flushTimer = null;

  function loadTurnsFromDisk(threadId) {
    if (turnsCache.has(threadId)) {
      return turnsCache.get(threadId);
    }
    const filePath = safeThreadFilePath(threadsDir, threadId);
    const parsed = readJsonFileSync(filePath, () => []);
    const turns = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.turns)
        ? parsed.turns
        : [];
    turnsCache.set(threadId, turns);
    return turns;
  }

  function persistIndexSync() {
    atomicWriteJsonSync(indexPath, index);
    indexDirty = false;
  }

  function persistTurnsSync(threadId) {
    const turns = turnsCache.get(threadId);
    if (!turns) return;
    const filePath = safeThreadFilePath(threadsDir, threadId);
    atomicWriteJsonSync(filePath, turns);
    dirtyTurns.delete(threadId);
  }

  function scheduleDeferredFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushAll();
    }, 150);
    flushTimer.unref?.();
  }

  function flushAll() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (indexDirty || !existsSync(indexPath)) {
      persistIndexSync();
    }
    for (const threadId of Array.from(dirtyTurns)) {
      persistTurnsSync(threadId);
    }
  }

  // Reconcile any persisted threads/turns left in 'running' or 'waiting_approval'
  // from a prior unclean shutdown.
  function reconcileUncleanShutdown() {
    const now = Date.now();
    let indexChanged = false;

    for (const thread of index.threads) {
      let threadTurnsChanged = false;
      let turns = [];
      try {
        turns = loadTurnsFromDisk(thread.id);
      } catch {
        turns = [];
      }

      for (const turn of turns) {
        if (UNCLEAN_STATUSES.has(turn.status)) {
          turn.status = 'failed';
          turn.error = CRASH_ERROR_MESSAGE;
          turn.finishedAt = turn.finishedAt ?? now;
          threadTurnsChanged = true;
        }
      }

      if (threadTurnsChanged) {
        persistTurnsSync(thread.id);
      }

      if (UNCLEAN_STATUSES.has(thread.status) || threadTurnsChanged) {
        if (UNCLEAN_STATUSES.has(thread.status)) {
          thread.status = 'idle';
        }
        thread.updatedAt = now;
        indexChanged = true;
      }
    }

    if (indexChanged || !existsSync(indexPath)) {
      persistIndexSync();
    }
  }

  reconcileUncleanShutdown();

  return {
    getDataDir() {
      return resolvedDataDir;
    },

    listProjects() {
      const sorted = [...index.projects].sort(
        (a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0)
      );
      return clone(sorted);
    },

    getProject(id) {
      const project = index.projects.find((p) => p.id === id);
      return project ? clone(project) : null;
    },

    addProject(project) {
      const entry = clone(project);
      const idx = index.projects.findIndex((p) => p.id === entry.id);
      if (idx >= 0) {
        index.projects[idx] = entry;
      } else {
        index.projects.push(entry);
      }
      persistIndexSync();
      return clone(entry);
    },

    removeProject(id) {
      const before = index.projects.length;
      index.projects = index.projects.filter((p) => p.id !== id);
      if (index.projects.length !== before) {
        persistIndexSync();
        return true;
      }
      return false;
    },

    touchProject(id) {
      const project = index.projects.find((p) => p.id === id);
      if (!project) return null;
      project.lastUsedAt = Date.now();
      persistIndexSync();
      return clone(project);
    },

    listThreads({ projectId, includeArchived = false } = {}) {
      const filtered = index.threads.filter((t) => {
        if (projectId != null && t.projectId !== projectId) return false;
        if (!includeArchived && t.archived) return false;
        return true;
      });
      filtered.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      return clone(filtered);
    },

    getThread(id) {
      const thread = index.threads.find((t) => t.id === id);
      return thread ? clone(thread) : null;
    },

    saveThread(thread) {
      const entry = clone(thread);
      const idx = index.threads.findIndex((t) => t.id === entry.id);
      if (idx >= 0) {
        index.threads[idx] = entry;
      } else {
        index.threads.push(entry);
      }
      persistIndexSync();
      return clone(entry);
    },

    deleteThread(id) {
      const before = index.threads.length;
      index.threads = index.threads.filter((t) => t.id !== id);
      turnsCache.delete(id);
      dirtyTurns.delete(id);
      try {
        const filePath = safeThreadFilePath(threadsDir, id);
        rmSync(filePath, { force: true });
      } catch {
        // Ignore invalid IDs during deletion.
      }
      if (index.threads.length !== before) {
        persistIndexSync();
        return true;
      }
      return false;
    },

    getTurns(threadId) {
      return clone(loadTurnsFromDisk(threadId));
    },

    saveTurns(threadId, turns) {
      const list = clone(Array.isArray(turns) ? turns : []);
      turnsCache.set(threadId, list);
      persistTurnsSync(threadId);
      return clone(list);
    },

    appendTurn(threadId, turn) {
      const turns = loadTurnsFromDisk(threadId);
      const entry = clone(turn);
      turns.push(entry);
      persistTurnsSync(threadId);
      return clone(entry);
    },

    updateTurn(threadId, turnId, updater, { defer = false } = {}) {
      const turns = loadTurnsFromDisk(threadId);
      const idx = turns.findIndex((t) => t.id === turnId);
      if (idx < 0) return null;

      const draft = clone(turns[idx]);
      let next;
      if (typeof updater === 'function') {
        next = updater(draft) ?? draft;
      } else if (updater && typeof updater === 'object') {
        next = { ...draft, ...clone(updater) };
      } else {
        next = draft;
      }

      turns[idx] = next;
      if (defer) {
        dirtyTurns.add(threadId);
        scheduleDeferredFlush();
      } else {
        persistTurnsSync(threadId);
      }
      return clone(next);
    },

    flushAll,
  };
}
