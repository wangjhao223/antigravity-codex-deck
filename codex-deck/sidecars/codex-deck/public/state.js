/**
 * Central state store, selectors, and SSE reconciliation for Codex Deck.
 */
((global) => {
  'use strict';

const COMPOSER_PREFS_STORAGE_KEY = 'codex_deck_composer_prefs';
const DIFF_VIEW_MODE_STORAGE_KEY = 'codex_deck_diff_view_mode';
const DIFF_WRAP_STORAGE_KEY = 'codex_deck_diff_wrap';
const DIFF_TREE_STORAGE_KEY = 'codex_deck_diff_tree';
const NOTIFY_SOUND_STORAGE_KEY = 'codex_deck_notify_sound';
const OVERVIEW_COLLAPSED_STORAGE_KEY = 'codex_deck_overview_collapsed';

function loadOverviewCollapsed() {
  try {
    return global.localStorage?.getItem(OVERVIEW_COLLAPSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function saveOverviewCollapsed(collapsed) {
  try {
    global.localStorage?.setItem(OVERVIEW_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
  } catch {
    // ignore storage errors in restricted contexts
  }
}

function loadNotifySound() {
  try {
    return global.localStorage?.getItem(NOTIFY_SOUND_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

function saveNotifySound(enabled) {
  try {
    global.localStorage?.setItem(NOTIFY_SOUND_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // ignore storage errors in restricted contexts
  }
}

function createEmptyFilePreview() {
  return {
    loading: false,
    error: null,
    data: null,
    requestedPath: '',
    line: null,
    endLine: null,
  };
}

function loadDiffViewMode() {
  try {
    return global.localStorage?.getItem(DIFF_VIEW_MODE_STORAGE_KEY) === 'split' ? 'split' : 'unified';
  } catch {
    return 'unified';
  }
}

function loadDiffWrapLines() {
  try {
    return global.localStorage?.getItem(DIFF_WRAP_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function loadDiffTreeOpen() {
  try {
    return global.localStorage?.getItem(DIFF_TREE_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

const VALID_EFFORT_LABELS = {
  none: '无 (none)',
  minimal: '极简 (minimal)',
  low: '低 (low)',
  medium: '中 (medium)',
  high: '高 (high)',
  xhigh: '极高 (xhigh)',
  max: '最大 (max)',
  ultra: '极限 (ultra)',
  persistent: '持续 (persistent)',
};

const GOAL_STATUS_META = {
  active: { label: '持续进行中', tone: 'active' },
  paused: { label: '已暂停', tone: 'paused' },
  blocked: { label: '已受阻', tone: 'warn' },
  usageLimited: { label: '额度受限', tone: 'warn' },
  budgetLimited: { label: '预算已满', tone: 'warn' },
  complete: { label: '已完成', tone: 'complete' },
};

function getGoalStatusMeta(status) {
  return GOAL_STATUS_META[status] || { label: status || '未知状态', tone: 'paused' };
}

function normalizeCliSettings(raw) {
  if (!raw || typeof raw !== 'object') {
    return { config: null, permissionProfiles: [], experimentalFeatures: [] };
  }
  const source = raw.cliSettings && typeof raw.cliSettings === 'object' ? raw.cliSettings : raw;
  return {
    config: source.config && typeof source.config === 'object' ? source.config : null,
    permissionProfiles: Array.isArray(source.permissionProfiles) ? source.permissionProfiles : [],
    experimentalFeatures: Array.isArray(source.experimentalFeatures) ? source.experimentalFeatures : [],
    ...(source.fetchedAt ? { fetchedAt: source.fetchedAt } : {}),
  };
}

function loadComposerPrefs() {
  try {
    const raw = global.localStorage?.getItem(COMPOSER_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveComposerPrefs(prefs) {
  try {
    global.localStorage?.setItem(COMPOSER_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage errors in restricted contexts
  }
}

const PERMISSION_MODES = [
  { value: 'supervised', label: '受控审批', shortLabel: '受控审批', desc: '命令与文件写入前请求确认' },
  { value: 'read-only', label: '只读模式', shortLabel: '只读', desc: '仅检索和阅读代码，禁止修改' },
  { value: 'workspace-write', label: '工作区写入', shortLabel: '工作区写入', desc: '允许在工作区内直接读写执行' },
  { value: 'full-access', label: '完全访问', shortLabel: '完全访问', desc: '无沙盒限制自动执行（谨慎使用）' },
];

function formatEffortLabel(effort) {
  return VALID_EFFORT_LABELS[effort] || effort;
}

function createAppStore() {
  /** @type {Set<Function>} */
  const listeners = new Set();

  const savedPrefs = loadComposerPrefs();

  const state = {
    authError: null,
    sseStatus: 'connecting', // 'connecting' | 'connected' | 'reconnecting'
    loading: true,
    codex: null,
    models: [],
    cliSettings: normalizeCliSettings(null),
    projects: [],
    threads: [],
    pendingApprovals: [],

    activeProjectId: null,
    activeThreadId: null, // null => new thread draft mode
    turnsByThread: new Map(),
    loadedThreads: new Set(),
    queues: {}, // { [threadId]: QueueItem[] }
    unreadDoneThreads: {}, // { [threadId]: 'completed' | 'failed' }
    notifySound: loadNotifySound(),
    filePreview: createEmptyFilePreview(),
    composerAttachments: [], // Array<{ path, name, isImage, size }>
    sideChatsByThread: new Map(), // key (threadId | '__draft__') -> SideChatGroup { threadId, activeSideChatId, sessions: SideChatSession[] }

    draft: {
      model: typeof savedPrefs.model === 'string' && savedPrefs.model ? savedPrefs.model : 'default',
      reasoningEffort: typeof savedPrefs.reasoningEffort === 'string' ? savedPrefs.reasoningEffort : '',
      serviceTier: typeof savedPrefs.serviceTier === 'string' ? savedPrefs.serviceTier : '',
      approvalsReviewer: typeof savedPrefs.approvalsReviewer === 'string' ? savedPrefs.approvalsReviewer : '',
      permissionMode: 'supervised',
      workspaceMode: 'direct',
    },

    layoutMode: 'wide', // 'wide' | 'narrow'
    sidebarOpen: false,
    sidebarCollapsed: false,
    diffDrawerOpen: false,
    rightPanelOpen: false,
    rightPanelUserToggled: false,
    rightPanelTab: 'side', // 'side' | 'diff' | 'preview' | 'subagent'
    overviewCollapsed: loadOverviewCollapsed(),
    overviewOverlayOpen: false,
    openDropdown: null, // 'project' | 'model' | 'effort' | 'permission' | null
    showArchived: false,

    diff: createEmptyDiffState(),

    expandedKeys: new Set(), // remembers open <details> keys across re-renders
    busyApprovals: new Set(),
    editingThreadId: null,
    addProjectModalOpen: false,
    deleteThreadTarget: null,
    patchModal: null, // { patch: string, branch: string } | null
    toast: null,
  };

  let notifyScheduled = false;
  const emitNow = () => {
    notifyScheduled = false;
    for (const fn of listeners) {
      fn(state);
    }
  };

  const emit = () => {
    if (!notifyScheduled) {
      notifyScheduled = true;
      queueMicrotask(emitNow);
    }
  };

  const emitSync = () => {
    notifyScheduled = false;
    emitNow();
  };

  const applySideChatInternal = (payload, { forceActive = false, preferredSideChatId = null } = {}) => {
    if (!payload || typeof payload !== 'object' || !payload.threadId) return null;
    const incoming = normalizeSideChatGroup(payload, payload.threadId);
    const prev = state.sideChatsByThread.get(incoming.threadId);
    const prevActiveId = prev?.activeSideChatId || '';
    const hasSession = (id) => Boolean(id && incoming.sessions.some((s) => s.id === id));

    let nextActiveId = incoming.activeSideChatId;
    if (preferredSideChatId && hasSession(preferredSideChatId)) {
      nextActiveId = preferredSideChatId;
    } else if (forceActive && hasSession(incoming.activeSideChatId)) {
      nextActiveId = incoming.activeSideChatId;
    } else if (prevActiveId && hasSession(prevActiveId)) {
      nextActiveId = prevActiveId;
    } else if (!hasSession(nextActiveId)) {
      nextActiveId = incoming.sessions[0].id;
    }

    const nextGroup = buildSideChatGroupObject(incoming.threadId, incoming.sessions, nextActiveId);
    state.sideChatsByThread.set(incoming.threadId, nextGroup);
    return nextGroup;
  };

  const findSideChatSession = (group, sideChatId) => {
    if (!group || !Array.isArray(group.sessions) || group.sessions.length === 0) return null;
    if (sideChatId) {
      return group.sessions.find((s) => s.id === sideChatId || s.sideChatId === sideChatId) || null;
    }
    return group.sessions.find((s) => s.id === group.activeSideChatId) || group.sessions[0] || null;
  };

  return {
    getState() {
      return state;
    },

    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    notify(sync = false) {
      if (sync) emitSync();
      else emit();
    },

    setSseStatus(status) {
      if (state.sseStatus !== status) {
        state.sseStatus = status;
        emit();
      }
    },

    applyBootstrap(data) {
      const prevGoals = new Map();
      for (const t of state.threads) {
        if (t?.id && t.goal !== undefined) {
          prevGoals.set(t.id, t.goal);
        }
      }
      state.loading = false;
      state.authError = null;
      state.codex = data?.codex || null;
      state.models = Array.isArray(data?.models) ? data.models : [];
      if (data?.cliSettings !== undefined) {
        state.cliSettings = normalizeCliSettings(data.cliSettings);
      }
      state.projects = Array.isArray(data?.projects) ? data.projects : [];
      const incomingThreads = Array.isArray(data?.threads) ? data.threads : [];
      state.threads = sortThreads(incomingThreads.map((t) => (
        t && t.goal === undefined && prevGoals.has(t.id)
          ? { ...t, goal: prevGoals.get(t.id) }
          : t
      )));
      state.pendingApprovals = Array.isArray(data?.pendingApprovals) ? data.pendingApprovals : [];

      if (state.activeThreadId && !state.threads.some((t) => t.id === state.activeThreadId)) {
        state.activeThreadId = null;
      }

      if (state.activeThreadId) {
        const activeThread = state.threads.find((t) => t.id === state.activeThreadId);
        if (activeThread) {
          state.activeProjectId = activeThread.projectId;
        }
      }

      if (!state.activeProjectId || !state.projects.some((p) => p.id === state.activeProjectId)) {
        state.activeProjectId = state.projects[0]?.id || null;
      }

      // Auto-select most recent active thread on first boot only if none chosen yet?
      // Keep draft mode if no threads exist; if threads exist and we haven't picked one yet on initial load:
      // Let's keep activeThreadId as-is so user can immediately type or click a thread.
      emit();
    },

    applyThreadDetail(detail) {
      if (!detail?.thread) return;
      upsertThreadInList(state, detail.thread);
      const existingTurns = state.turnsByThread.get(detail.thread.id) || [];
      const existingById = new Map(existingTurns.map((t) => [t.id, t]));
      const incomingTurns = Array.isArray(detail.turns) ? detail.turns : [];

      const reconciled = incomingTurns.map((turn) => {
        const prev = existingById.get(turn.id);
        if (!prev) return cloneTurn(turn);
        const terminalStatuses = new Set(['completed', 'aborted', 'failed']);
        const prevIsTerminal = terminalStatuses.has(prev.status);
        const incomingIsActive = turn.status === 'running' || turn.status === 'waiting_approval';
        return {
          ...turn,
          ...(prevIsTerminal && incomingIsActive
            ? {
                status: prev.status,
                finishedAt: prev.finishedAt ?? turn.finishedAt,
                usage: prev.usage ?? turn.usage,
                error: prev.error ?? turn.error,
              }
            : {}),
          events: mergeEvents(turn.events, prev.events),
        };
      });

      // Preserve any newly started turn that arrived via SSE while GET was in-flight
      const seenIds = new Set(reconciled.map((t) => t.id));
      for (const prev of existingTurns) {
        if (!seenIds.has(prev.id)) {
          reconciled.push(cloneTurn(prev));
        }
      }

      state.turnsByThread.set(detail.thread.id, reconciled);
      state.loadedThreads.add(detail.thread.id);
      if (Array.isArray(detail.queue)) {
        state.queues = { ...state.queues, [detail.thread.id]: [...detail.queue] };
      }

      // Reconcile pending approvals for this thread from authoritative detail
      const otherApprovals = state.pendingApprovals.filter((a) => a.threadId !== detail.thread.id);
      const threadApprovals = Array.isArray(detail.pendingApprovals) ? detail.pendingApprovals : [];
      state.pendingApprovals = [...otherApprovals, ...threadApprovals];

      emit();
    },

    applyCliSettings(cliSettings) {
      state.cliSettings = normalizeCliSettings(cliSettings);
      emit();
    },

    setThreadQueue(threadId, queue) {
      if (!threadId) return;
      state.queues = {
        ...state.queues,
        [threadId]: Array.isArray(queue) ? [...queue] : [],
      };
      emit();
    },

    markThreadUnreadDone(threadId, status = 'completed') {
      if (!threadId) return;
      const nextStatus = status === 'failed' ? 'failed' : 'completed';
      if (state.unreadDoneThreads[threadId] === nextStatus) return;
      state.unreadDoneThreads = {
        ...state.unreadDoneThreads,
        [threadId]: nextStatus,
      };
      emit();
    },

    clearThreadUnreadDone(threadId) {
      if (!threadId || !Object.prototype.hasOwnProperty.call(state.unreadDoneThreads, threadId)) return;
      const next = { ...state.unreadDoneThreads };
      delete next[threadId];
      state.unreadDoneThreads = next;
      emit();
    },

    setNotifySound(enabled) {
      const next = Boolean(enabled);
      state.notifySound = next;
      saveNotifySound(next);
      emit();
    },

    setOverviewCollapsed(collapsed) {
      const next = Boolean(collapsed);
      state.overviewCollapsed = next;
      state.overviewOverlayOpen = false;
      saveOverviewCollapsed(next);
      emit();
    },

    setThreadGoal(threadId, goal) {
      if (!threadId) return;
      const normalized = goal && typeof goal === 'object' ? goal : null;
      const thread = state.threads.find((t) => t.id === threadId);
      if (!thread) return;
      thread.goal = normalized;
      emit();
    },

    applySideChat(payload, options = {}) {
      const next = applySideChatInternal(payload, options);
      if (next) {
        emit();
      }
      return next;
    },

    selectSideChat(threadId, sideChatId) {
      const key = threadId || '__draft__';
      const existing = state.sideChatsByThread.get(key);
      if (!existing || !sideChatId) return;
      const group = normalizeSideChatGroup(existing, key);
      if (!group.sessions.some((s) => s.id === sideChatId)) return;
      if (existing.activeSideChatId === sideChatId && Array.isArray(existing.sessions)) return;
      state.sideChatsByThread.set(key, buildSideChatGroupObject(key, group.sessions, sideChatId));
      emit();
    },

    patchSideChatSession(threadId, sideChatId, patch = {}) {
      const key = threadId || '__draft__';
      const existing = state.sideChatsByThread.get(key);
      if (!existing || !sideChatId || !patch || typeof patch !== 'object') return null;
      const group = normalizeSideChatGroup(existing, key);
      const nextSessions = group.sessions.map((s) => {
        if (s.id !== sideChatId && s.sideChatId !== sideChatId) return s;
        return normalizeSideChatSession({
          ...s,
          ...('title' in patch ? { title: patch.title } : {}),
          ...('model' in patch ? { model: patch.model } : {}),
          ...('reasoningEffort' in patch ? { reasoningEffort: patch.reasoningEffort } : {}),
          updatedAt: Date.now(),
        }, key);
      });
      const nextActiveId = patch.select && nextSessions.some((s) => s.id === sideChatId)
        ? sideChatId
        : group.activeSideChatId;
      const nextGroup = buildSideChatGroupObject(key, nextSessions, nextActiveId);
      state.sideChatsByThread.set(key, nextGroup);
      emit();
      return nextGroup;
    },

    persistDraftPrefs() {
      saveComposerPrefs({
        model: state.draft.model || 'default',
        reasoningEffort: state.draft.reasoningEffort || '',
        serviceTier: state.draft.serviceTier || '',
        approvalsReviewer: state.draft.approvalsReviewer || '',
      });
    },

    upsertThread(thread) {
      if (!thread?.id) return;
      upsertThreadInList(state, thread);
      if (!state.activeProjectId && thread.projectId) {
        state.activeProjectId = thread.projectId;
      }
      emit();
    },

    upsertTurn(threadId, turn) {
      if (!threadId || !turn?.id) return;
      let turns = state.turnsByThread.get(threadId);
      if (!turns) {
        turns = [];
        state.turnsByThread.set(threadId, turns);
      }
      const idx = turns.findIndex((t) => t.id === turn.id);
      if (idx >= 0) {
        const existing = turns[idx];
        const terminalStatuses = new Set(['completed', 'aborted', 'failed']);
        const prevIsTerminal = terminalStatuses.has(existing.status);
        const incomingIsActive = turn.status === 'running' || turn.status === 'waiting_approval';
        const mergedEvents = mergeEvents(existing.events, turn.events);
        const mergedCompaction = (existing.compaction || turn.compaction)
          ? {
              ...(turn.compaction && typeof turn.compaction === 'object' ? turn.compaction : {}),
              ...(prevIsTerminal && incomingIsActive && existing.compaction && typeof existing.compaction === 'object'
                ? existing.compaction
                : {}),
            }
          : undefined;
        turns[idx] = {
          ...existing,
          ...turn,
          status: prevIsTerminal && incomingIsActive ? existing.status : (turn.status || existing.status),
          finishedAt: prevIsTerminal && incomingIsActive ? existing.finishedAt : (turn.finishedAt ?? existing.finishedAt),
          error: prevIsTerminal && incomingIsActive ? existing.error : (turn.error ?? existing.error),
          ...(mergedCompaction ? { compaction: mergedCompaction } : {}),
          events: mergedEvents,
        };
      } else {
        turns.push(cloneTurn(turn));
      }
      state.loadedThreads.add(threadId);
      emit();
    },

    replaceThreadTurns(threadId, thread, turns) {
      if (!threadId) return;
      if (thread?.id) {
        upsertThreadInList(state, thread);
      }
      const nextTurns = Array.isArray(turns) ? turns.map(cloneTurn) : [];
      state.turnsByThread.set(threadId, nextTurns);
      state.loadedThreads.add(threadId);
      state.pendingApprovals = state.pendingApprovals.filter((a) => a.threadId !== threadId);
      emit();
    },

    applySseEvent(eventName, payload) {
      if (!payload && eventName !== 'connected') return;

      switch (eventName) {
        case 'connected':
          break;

        case 'project_updated': {
          const projects = Array.isArray(payload.projects) ? payload.projects : [];
          state.projects = projects;
          if (!state.activeProjectId || !projects.some((p) => p.id === state.activeProjectId)) {
            state.activeProjectId = projects[0]?.id || null;
          }
          emit();
          break;
        }

        case 'cli_settings_updated': {
          state.cliSettings = normalizeCliSettings(payload?.cliSettings || payload);
          emit();
          break;
        }

        case 'thread_goal_updated': {
          const { threadId, goal } = payload || {};
          if (threadId) {
            const thread = state.threads.find((t) => t.id === threadId);
            if (thread) {
              thread.goal = goal && typeof goal === 'object' ? goal : null;
              emit();
            }
          }
          break;
        }

        case 'thread_goal_cleared': {
          const { threadId } = payload || {};
          if (threadId) {
            const thread = state.threads.find((t) => t.id === threadId);
            if (thread) {
              thread.goal = null;
              emit();
            }
          }
          break;
        }

        case 'thread_updated': {
          if (payload.thread) {
            upsertThreadInList(state, payload.thread);
            emit();
          }
          break;
        }

        case 'thread_reverted': {
          const revertedThread = payload.thread;
          const targetId = revertedThread?.id || payload.threadId;
          if (targetId) {
            if (revertedThread) {
              upsertThreadInList(state, revertedThread);
            }
            const nextTurns = Array.isArray(payload.turns) ? payload.turns.map(cloneTurn) : [];
            state.turnsByThread.set(targetId, nextTurns);
            state.loadedThreads.add(targetId);
            state.pendingApprovals = state.pendingApprovals.filter((a) => a.threadId !== targetId);
            emit();
          }
          break;
        }

        case 'thread_queue_updated': {
          const { threadId, queue } = payload || {};
          if (threadId) {
            state.queues = {
              ...state.queues,
              [threadId]: Array.isArray(queue) ? [...queue] : [],
            };
            emit();
          }
          break;
        }

        case 'thread_deleted': {
          const { threadId } = payload;
          state.threads = state.threads.filter((t) => t.id !== threadId);
          state.turnsByThread.delete(threadId);
          state.loadedThreads.delete(threadId);
          state.sideChatsByThread.delete(threadId);
          if (Object.prototype.hasOwnProperty.call(state.queues, threadId)) {
            const nextQueues = { ...state.queues };
            delete nextQueues[threadId];
            state.queues = nextQueues;
          }
          if (Object.prototype.hasOwnProperty.call(state.unreadDoneThreads, threadId)) {
            const nextUnread = { ...state.unreadDoneThreads };
            delete nextUnread[threadId];
            state.unreadDoneThreads = nextUnread;
          }
          state.pendingApprovals = state.pendingApprovals.filter((a) => a.threadId !== threadId);
          if (state.activeThreadId === threadId) {
            const nextThread = state.threads.find((t) => t.projectId === state.activeProjectId && !t.archived)
              || state.threads.find((t) => !t.archived)
              || null;
            state.activeThreadId = nextThread ? nextThread.id : null;
            state.diff = createEmptyDiffState(state.diff);
          }
          emit();
          break;
        }

        case 'turn_started': {
          const { threadId, turn } = payload;
          if (!threadId || !turn) break;
          let turns = state.turnsByThread.get(threadId);
          if (!turns) {
            turns = [];
            state.turnsByThread.set(threadId, turns);
          }
          const idx = turns.findIndex((t) => t.id === turn.id);
          if (idx >= 0) {
            const existing = turns[idx];
            turns[idx] = {
              ...existing,
              ...turn,
              events: mergeEvents(existing.events, turn.events),
            };
          } else {
            turns.push(cloneTurn(turn));
          }
          const thread = state.threads.find((t) => t.id === threadId);
          if (thread) {
            thread.status = 'running';
          }
          emit();
          break;
        }

        case 'turn_event': {
          const { threadId, turnId, event } = payload;
          if (!threadId || !turnId || !event) break;
          let turns = state.turnsByThread.get(threadId);
          if (!turns) {
            // If user hasn't opened this thread yet, skip caching partial turn events;
            // full turn history will load when selected.
            break;
          }
          let turn = turns.find((t) => t.id === turnId);
          if (!turn) {
            turn = {
              id: turnId,
              threadId,
              prompt: '',
              status: 'running',
              startedAt: event.ts || Date.now(),
              events: [],
            };
            turns.push(turn);
          }
          if (!Array.isArray(turn.events)) {
            turn.events = [];
          }
          if (!event.id || !turn.events.some((e) => e.id === event.id)) {
            turn.events.push(event);
          }
          emit();
          break;
        }

        case 'turn_updated': {
          const { threadId, turnId, status, kind, compaction, usage, finishedAt, error } = payload;
          if (!threadId || !turnId) break;
          const turns = state.turnsByThread.get(threadId);
          if (turns) {
            const turn = turns.find((t) => t.id === turnId);
            if (turn) {
              if (status) turn.status = status;
              if (kind !== undefined) turn.kind = kind;
              if (compaction !== undefined) {
                turn.compaction = compaction && typeof compaction === 'object'
                  ? { ...(turn.compaction && typeof turn.compaction === 'object' ? turn.compaction : {}), ...compaction }
                  : compaction;
              }
              if (usage) turn.usage = usage;
              if (finishedAt !== undefined) turn.finishedAt = finishedAt;
              if (error !== undefined) turn.error = error;
            }
          }
          emit();
          break;
        }

        case 'approval_requested': {
          const approval = payload;
          if (!approval?.approvalId) break;
          const idx = state.pendingApprovals.findIndex((a) => a.approvalId === approval.approvalId);
          if (idx >= 0) {
            state.pendingApprovals[idx] = approval;
          } else {
            state.pendingApprovals.push(approval);
          }
          const thread = state.threads.find((t) => t.id === approval.threadId);
          if (thread) {
            thread.status = 'waiting_approval';
          }
          emit();
          break;
        }

        case 'approval_resolved': {
          const { approvalId, threadId, turnId, decision, answerSummary } = payload;
          state.pendingApprovals = state.pendingApprovals.filter((a) => a.approvalId !== approvalId);
          state.busyApprovals.delete(approvalId);
          const turns = state.turnsByThread.get(threadId);
          if (turns && turnId) {
            const turn = turns.find((t) => t.id === turnId);
            if (turn) {
              if (!Array.isArray(turn.events)) turn.events = [];
              const already = turn.events.some(
                (e) => e.type === 'approval_resolved' && e.approvalId === approvalId,
              );
              if (!already) {
                turn.events.push({
                  id: `resolved-${approvalId}`,
                  ts: Date.now(),
                  type: 'approval_resolved',
                  approvalId,
                  decision,
                  ...(answerSummary ? { answerSummary } : {}),
                });
              }
            }
          }
          emit();
          break;
        }

        case 'side_chat_updated': {
          if (payload?.threadId) {
            applySideChatInternal(payload, { forceActive: false });
            emit();
          }
          break;
        }

        case 'side_chat_event': {
          const { threadId, sideChatId, turnId, event } = payload || {};
          if (!threadId || !turnId || !event) break;
          const group = state.sideChatsByThread.get(threadId);
          if (!group) break;
          const session = findSideChatSession(group, sideChatId);
          if (!session) break;
          const turn = session.turns.find((t) => t.id === turnId);
          if (turn) {
            if (!Array.isArray(turn.events)) turn.events = [];
            if (!event.id || !turn.events.some((e) => e.id === event.id)) {
              turn.events.push(event);
            }
          }
          emit();
          break;
        }

        case 'side_chat_done': {
          const { threadId, sideChatId, turnId, status, finishedAt, error } = payload || {};
          if (!threadId || !turnId) break;
          const group = state.sideChatsByThread.get(threadId);
          if (!group) break;
          const session = findSideChatSession(group, sideChatId);
          if (session) {
            const turn = session.turns.find((t) => t.id === turnId);
            if (turn) {
              turn.status = status || 'completed';
              if (finishedAt) turn.finishedAt = finishedAt;
              if (error) turn.error = error;
            }
            session.status = status === 'failed' ? 'error' : 'idle';
            if (finishedAt) session.updatedAt = finishedAt;
            if (group.activeSideChatId === session.id) {
              group.status = session.status;
              group.turns = session.turns;
            }
            emit();
          }
          break;
        }

        default:
          break;
      }
    },
  };
}

function createEmptyDiffState(prefs = null) {
  const viewMode = prefs?.viewMode === 'split'
    ? 'split'
    : (prefs?.viewMode === 'unified' ? 'unified' : loadDiffViewMode());
  const wrapLines = typeof prefs?.wrapLines === 'boolean'
    ? prefs.wrapLines
    : loadDiffWrapLines();
  const treeOpen = typeof prefs?.treeOpen === 'boolean'
    ? prefs.treeOpen
    : loadDiffTreeOpen();
  return {
    threadId: null,
    loading: false,
    error: null,
    data: null,
    actionBusy: false,
    actionResult: null,
    selectedFilePath: '',
    viewMode,
    wrapLines,
    treeOpen,
    collapsedDirs: {},
    collapsedFiles: {},
  };
}

function normalizeSideChatSession(raw, fallbackThreadId = '__draft__') {
  const src = raw && typeof raw === 'object' ? raw : {};
  const id = (typeof src.id === 'string' && src.id.trim())
    ? src.id.trim()
    : ((typeof src.sideChatId === 'string' && src.sideChatId.trim()) ? src.sideChatId.trim() : 'default');
  const threadId = (typeof src.threadId === 'string' && src.threadId) ? src.threadId : fallbackThreadId;
  const rawModel = typeof src.model === 'string' ? src.model.trim() : '';
  const model = rawModel && rawModel !== 'inherit' ? rawModel : null;
  const rawEffort = typeof src.reasoningEffort === 'string' ? src.reasoningEffort.trim() : '';
  const reasoningEffort = rawEffort && rawEffort !== 'inherit' && rawEffort !== 'persistent' ? rawEffort : null;
  return {
    id,
    sideChatId: id,
    threadId,
    title: typeof src.title === 'string' ? src.title : '',
    model,
    reasoningEffort,
    sideProviderThreadId: src.sideProviderThreadId || null,
    forkedFromProviderThreadId: src.forkedFromProviderThreadId || null,
    status: src.status || 'idle',
    turns: Array.isArray(src.turns) ? src.turns.map(cloneTurn) : [],
    createdAt: src.createdAt || 0,
    updatedAt: src.updatedAt || 0,
  };
}

function buildSideChatGroupObject(threadId, sessions, activeSideChatId) {
  const list = sessions.length > 0 ? sessions : [normalizeSideChatSession({ id: 'default', threadId }, threadId)];
  const active = (activeSideChatId && list.find((s) => s.id === activeSideChatId)) || list[0];
  return {
    threadId,
    activeSideChatId: active.id,
    sideChatId: active.id,
    sessions: list,
    title: active.title,
    model: active.model,
    reasoningEffort: active.reasoningEffort,
    sideProviderThreadId: active.sideProviderThreadId,
    forkedFromProviderThreadId: active.forkedFromProviderThreadId,
    status: active.status,
    turns: active.turns,
  };
}

function normalizeSideChatGroup(raw, fallbackThreadId = '__draft__') {
  const src = raw && typeof raw === 'object' ? raw : {};
  const threadId = (typeof src.threadId === 'string' && src.threadId) ? src.threadId : fallbackThreadId;
  let sessions;
  if (Array.isArray(src.sessions) && src.sessions.length > 0) {
    sessions = src.sessions.map((s) => normalizeSideChatSession(s, threadId));
  } else {
    sessions = [normalizeSideChatSession({ ...src, id: src.sideChatId || src.id || 'default' }, threadId)];
  }
  const preferredId = src.activeSideChatId || src.sideChatId || sessions[0].id;
  return buildSideChatGroupObject(threadId, sessions, preferredId);
}

function getSideChatKey(state) {
  return state.activeThreadId || '__draft__';
}

function getActiveSideChatGroup(state) {
  const key = getSideChatKey(state);
  const existing = state.sideChatsByThread.get(key);
  if (!existing) {
    return buildSideChatGroupObject(key, [normalizeSideChatSession({ id: 'default', threadId: key }, key)], 'default');
  }
  if (Array.isArray(existing.sessions) && existing.sessions.length > 0) {
    return existing;
  }
  return normalizeSideChatGroup(existing, key);
}

function getActiveSideChat(state) {
  const group = getActiveSideChatGroup(state);
  return group.sessions.find((s) => s.id === group.activeSideChatId) || group.sessions[0];
}

function hasAnyRunningSideChat(state) {
  const group = getActiveSideChatGroup(state);
  return group.sessions.some((s) => s.status === 'running');
}

function sortThreads(threads) {
  return [...threads].sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
}

function upsertThreadInList(state, thread) {
  const idx = state.threads.findIndex((t) => t.id === thread.id);
  if (idx >= 0) {
    const prev = state.threads[idx];
    state.threads[idx] = thread.goal === undefined && prev?.goal !== undefined
      ? { ...thread, goal: prev.goal }
      : thread;
  } else {
    state.threads.unshift(thread);
  }
  state.threads = sortThreads(state.threads);
}

function cloneTurn(turn) {
  return {
    ...turn,
    events: Array.isArray(turn.events) ? [...turn.events] : [],
  };
}

function mergeEvents(existingEvents = [], incomingEvents = []) {
  const seen = new Set();
  const merged = [];
  for (const ev of [...existingEvents, ...incomingEvents]) {
    if (!ev) continue;
    if (ev.id) {
      if (seen.has(ev.id)) continue;
      seen.add(ev.id);
    }
    merged.push(ev);
  }
  return merged;
}

function getActiveProject(state) {
  if (!state.activeProjectId) return state.projects[0] || null;
  return state.projects.find((p) => p.id === state.activeProjectId) || state.projects[0] || null;
}

function getActiveThread(state) {
  if (!state.activeThreadId) return null;
  return state.threads.find((t) => t.id === state.activeThreadId) || null;
}

function getActiveTurns(state) {
  if (!state.activeThreadId) return [];
  return state.turnsByThread.get(state.activeThreadId) || [];
}

function getActivePendingApprovals(state) {
  if (!state.activeThreadId) return [];
  return state.pendingApprovals.filter((a) => a.threadId === state.activeThreadId);
}

function getPendingCountForThread(state, threadId) {
  let count = 0;
  for (const a of state.pendingApprovals) {
    if (a.threadId === threadId) count += 1;
  }
  return count;
}

function canUseWorktree(project) {
  if (!project) {
    return { allowed: false, reason: '请先添加并选择一个本地项目' };
  }
  if (!project.isGitRepo) {
    return { allowed: false, reason: '当前项目不是 Git 仓库，无法开启独立 Worktree' };
  }
  if (project.hasCommits === false) {
    return { allowed: false, reason: '当前 Git 仓库尚无任何提交，请先 commit 一次' };
  }
  return { allowed: true, reason: '在独立 Git Worktree 分支中执行，避免与主分支冲突' };
}

function getEffectiveDefaultModelSlug(state) {
  const models = state.models || [];
  const cfgModel = state.cliSettings?.config?.model;
  if (typeof cfgModel === 'string' && cfgModel.trim()) {
    const matched = models.find((m) => m.model === cfgModel || m.id === cfgModel);
    if (matched) return matched.model || matched.id || cfgModel.trim();
  }
  const flagged = models.find((m) => m.isDefault);
  if (flagged) return flagged.model || flagged.id || '';
  if (models[0]) return models[0].model || models[0].id || '';
  return typeof cfgModel === 'string' ? cfgModel.trim() : '';
}

function getModelRecord(state, modelSlug) {
  const models = state.models || [];
  if (!models.length) return null;
  if (!modelSlug || modelSlug === 'default') {
    const effectiveSlug = getEffectiveDefaultModelSlug(state);
    if (effectiveSlug) {
      const byEffective = models.find((m) => m.model === effectiveSlug || m.id === effectiveSlug);
      if (byEffective) return byEffective;
    }
    return models.find((m) => m.isDefault) || models[0];
  }
  return models.find((m) => m.model === modelSlug || m.id === modelSlug) || null;
}

function getReasoningEffortOptionsForModel(state, modelSlug) {
  const record = getModelRecord(state, modelSlug);
  const out = [];
  const seen = new Set();

  if (Array.isArray(record?.reasoningEffortOptions) && record.reasoningEffortOptions.length > 0) {
    for (const item of record.reasoningEffortOptions) {
      const effort = typeof item === 'string' ? item : item?.effort;
      if (effort && !seen.has(effort)) {
        seen.add(effort);
        out.push({
          effort,
          description: typeof item?.description === 'string' ? item.description : '',
        });
      }
    }
    if (out.length > 0) return out;
  }

  const rawList = record?.supportedReasoningEfforts;
  if (Array.isArray(rawList) && rawList.length > 0) {
    for (const item of rawList) {
      const effort = typeof item === 'string' ? item : item?.reasoningEffort;
      if (effort && !seen.has(effort)) {
        seen.add(effort);
        out.push({
          effort,
          description: typeof item?.description === 'string' ? item.description : '',
        });
      }
    }
    if (out.length > 0) return out;
  }

  return ['low', 'medium', 'high', 'xhigh'].map((effort) => ({ effort, description: '' }));
}

function getSupportedEffortsForModel(state, modelSlug) {
  return getReasoningEffortOptionsForModel(state, modelSlug).map((item) => item.effort);
}

function getEffectiveDefaultReasoningEffort(state, modelSlug) {
  const cfgEffort = state.cliSettings?.config?.modelReasoningEffort;
  if (typeof cfgEffort === 'string' && cfgEffort.trim()) {
    return cfgEffort.trim();
  }
  const record = getModelRecord(state, modelSlug);
  return typeof record?.defaultReasoningEffort === 'string' ? record.defaultReasoningEffort : '';
}

function getServiceTiersForModel(state, modelSlug) {
  const record = getModelRecord(state, modelSlug);
  const raw = record?.serviceTiers;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const id = typeof item === 'string' ? item : item?.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: (typeof item?.name === 'string' && item.name.trim()) ? item.name.trim() : id,
      description: typeof item?.description === 'string' ? item.description.trim() : '',
    });
  }
  return out;
}

function getEffectiveDefaultServiceTier(state, modelSlug) {
  const cfgTier = state.cliSettings?.config?.serviceTier;
  if (typeof cfgTier === 'string' && cfgTier.trim()) {
    return cfgTier.trim();
  }
  const record = getModelRecord(state, modelSlug);
  return typeof record?.defaultServiceTier === 'string' ? record.defaultServiceTier : '';
}

function getEffectiveDefaultApprovalsReviewer(state) {
  const cfgReviewer = state.cliSettings?.config?.approvalsReviewer;
  return typeof cfgReviewer === 'string' ? cfgReviewer.trim() : '';
}

function getPermissionProfileStatus(state, modeValue) {
  const profiles = state.cliSettings?.permissionProfiles;
  if (!Array.isArray(profiles) || profiles.length === 0) {
    return { allowed: true, description: null };
  }
  const normalized = String(modeValue || '').replace(/^:/, '');
  const matched = profiles.find((p) => {
    const pid = String(p?.id || '').replace(/^:/, '');
    return pid === normalized;
  });
  if (!matched) return { allowed: true, description: null };
  return {
    allowed: matched.allowed !== false,
    description: typeof matched.description === 'string' ? matched.description : null,
  };
}

/**
 * Group normalized turn events into renderable blocks:
 * - Consecutive thinking_delta -> single collapsible thinking block
 * - Consecutive text_delta -> single markdown block
 * - command_start + command_output + command_end (by callId) -> single command block
 * - file_change -> file change card
 * - approval_request + approval_resolved -> interactive/resolved approval card
 * - status -> compact status line
 *
 * @param {object[]} events
 * @param {object[]} pendingApprovals
 * @param {string} turnId
 * @param {boolean} isTurnActive
 */
function groupTurnEvents(events = [], pendingApprovals = [], turnId = '', isTurnActive = false) {
  const blocks = [];
  const commandMap = new Map();
  const approvalMap = new Map();
  const compactionMap = new Map();
  const compactionBlocks = [];
  const pendingSet = new Set(pendingApprovals.map((a) => a.approvalId));

  let currentThinking = null;
  let currentText = null;

  const flushText = () => {
    currentText = null;
  };
  const flushThinking = () => {
    currentThinking = null;
  };

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev || !ev.type) continue;

    if (ev.type === 'thinking_delta') {
      flushText();
      if (!currentThinking) {
        currentThinking = {
          kind: 'thinking',
          key: `${turnId}:think:${ev.id || i}`,
          text: String(ev.text ?? ''),
          streaming: isTurnActive && i === events.length - 1,
        };
        blocks.push(currentThinking);
      } else {
        currentThinking.text += String(ev.text ?? '');
        currentThinking.streaming = isTurnActive && i === events.length - 1;
      }
      continue;
    }

    if (ev.type === 'text_delta') {
      flushThinking();
      if (!currentText) {
        currentText = {
          kind: 'text',
          key: `${turnId}:text:${ev.id || i}`,
          text: String(ev.text ?? ''),
        };
        blocks.push(currentText);
      } else {
        currentText.text += String(ev.text ?? '');
      }
      continue;
    }

    flushThinking();
    flushText();

    if (ev.type === 'command_start') {
      const callId = ev.callId || `cmd-${ev.id || i}`;
      let block = commandMap.get(callId);
      if (!block) {
        block = {
          kind: 'command',
          key: `${turnId}:cmd:${callId}`,
          callId,
          command: ev.command || '',
          cwd: ev.cwd || '',
          output: '',
          exitCode: null,
          running: true,
          firstTs: ev.ts || 0,
          lastTs: ev.ts || 0,
        };
        commandMap.set(callId, block);
        blocks.push(block);
      } else {
        if (ev.command) block.command = ev.command;
        if (ev.cwd) block.cwd = ev.cwd;
        if (ev.ts) block.lastTs = Math.max(block.lastTs || 0, ev.ts);
      }
      continue;
    }

    if (ev.type === 'command_output') {
      const callId = ev.callId || `cmd-orphan-${i}`;
      let block = commandMap.get(callId);
      if (!block) {
        block = {
          kind: 'command',
          key: `${turnId}:cmd:${callId}`,
          callId,
          command: '(命令输出)',
          cwd: '',
          output: '',
          exitCode: null,
          running: true,
          firstTs: ev.ts || 0,
          lastTs: ev.ts || 0,
        };
        commandMap.set(callId, block);
        blocks.push(block);
      }
      block.output += String(ev.chunk ?? '');
      if (ev.ts) block.lastTs = Math.max(block.lastTs || 0, ev.ts);
      continue;
    }

    if (ev.type === 'command_end') {
      const callId = ev.callId || '';
      let block = commandMap.get(callId);
      if (!block) {
        block = {
          kind: 'command',
          key: `${turnId}:cmd:${callId || ev.id || i}`,
          callId: callId || String(i),
          command: '(命令)',
          cwd: '',
          output: '',
          exitCode: ev.exitCode ?? 0,
          running: false,
          firstTs: ev.ts || 0,
          lastTs: ev.ts || 0,
        };
        if (callId) commandMap.set(callId, block);
        blocks.push(block);
      } else {
        block.exitCode = ev.exitCode ?? 0;
        block.running = false;
        if (ev.ts) block.lastTs = Math.max(block.lastTs || 0, ev.ts);
      }
      continue;
    }

    if (ev.type === 'file_change') {
      blocks.push({
        kind: 'file_change',
        key: `${turnId}:fc:${ev.id || i}`,
        path: ev.path || '',
        changeKind: ev.kind || 'modify',
        diff: ev.diff || '',
        firstTs: ev.ts || 0,
        lastTs: ev.ts || 0,
      });
      continue;
    }

    if (ev.type === 'approval_request') {
      const approvalId = ev.approvalId || ev.id || `apr-${i}`;
      let block = approvalMap.get(approvalId);
      if (!block) {
        block = {
          kind: 'approval',
          key: `${turnId}:apr:${approvalId}`,
          approvalId,
          approvalKind: ev.kind || 'command',
          summary: ev.summary || '请求执行权限',
          detail: ev.detail,
          pending: pendingSet.has(approvalId),
          decision: null,
          answerSummary: '',
          firstTs: ev.ts || 0,
          lastTs: ev.ts || 0,
        };
        approvalMap.set(approvalId, block);
        blocks.push(block);
      }
      continue;
    }

    if (ev.type === 'approval_resolved') {
      const approvalId = ev.approvalId;
      const block = approvalId ? approvalMap.get(approvalId) : null;
      if (block) {
        block.pending = false;
        block.decision = ev.decision || 'allow';
        if (ev.ts) block.lastTs = Math.max(block.lastTs || 0, ev.ts);
        if (typeof ev.answerSummary === 'string' && ev.answerSummary) {
          block.answerSummary = ev.answerSummary;
        }
      }
      continue;
    }

    if (ev.type === 'agent_questions') {
      const questions = Array.isArray(ev.questions) ? ev.questions : [];
      if (questions.length > 0) {
        blocks.push({
          kind: 'agent_questions',
          key: `${turnId}:aq:${ev.id || i}`,
          questions,
        });
      }
      continue;
    }

    if (ev.type === 'plan_update') {
      blocks.push({
        kind: 'plan',
        key: `${turnId}:plan`,
        explanation: ev.explanation || '',
        steps: Array.isArray(ev.steps) ? ev.steps : [],
      });
      continue;
    }

    if (ev.type === 'subagent_update') {
      blocks.push({
        kind: 'subagent',
        key: `${turnId}:sub:${ev.agentThreadId || ev.callId || ev.id || i}`,
        label: ev.agentPath || ev.tool || '子代理',
        status: ev.status || 'running',
        model: ev.model || null,
        reasoningEffort: ev.reasoningEffort || null,
        prompt: ev.prompt || '',
      });
      continue;
    }

    if (ev.type === 'compaction_start') {
      const itemId = ev.itemId || '';
      const existing = itemId ? compactionMap.get(itemId) : null;
      if (existing) {
        if (ev.trigger) existing.trigger = ev.trigger;
        if (ev.beforeTokens) existing.beforeTokens = ev.beforeTokens;
        if (ev.afterTokens) existing.afterTokens = ev.afterTokens;
        if (ev.ts && !existing.startedAt) existing.startedAt = ev.ts;
      } else {
        const block = {
          kind: 'compaction',
          key: `${turnId}:compact:${itemId || ev.id || i}`,
          itemId,
          trigger: ev.trigger || 'auto',
          status: 'running',
          beforeTokens: ev.beforeTokens || null,
          afterTokens: ev.afterTokens || null,
          startedAt: ev.ts || 0,
          finishedAt: 0,
          error: '',
        };
        if (itemId) compactionMap.set(itemId, block);
        compactionBlocks.push(block);
        blocks.push(block);
      }
      continue;
    }

    if (ev.type === 'compaction_end') {
      const itemId = ev.itemId || '';
      let block = itemId ? compactionMap.get(itemId) : null;
      if (!block) {
        for (let j = compactionBlocks.length - 1; j >= 0; j -= 1) {
          if (compactionBlocks[j].status === 'running') {
            block = compactionBlocks[j];
            break;
          }
        }
      }
      if (!block) {
        block = {
          kind: 'compaction',
          key: `${turnId}:compact:${itemId || ev.id || i}`,
          itemId,
          trigger: ev.trigger || 'auto',
          status: ev.status || 'completed',
          beforeTokens: ev.beforeTokens || null,
          afterTokens: ev.afterTokens || null,
          startedAt: ev.startedAt || ev.ts || 0,
          finishedAt: ev.ts || 0,
          error: ev.error || '',
        };
        if (itemId) compactionMap.set(itemId, block);
        compactionBlocks.push(block);
        blocks.push(block);
      } else {
        if (ev.trigger) block.trigger = ev.trigger;
        block.status = ev.status || 'completed';
        if (ev.beforeTokens) block.beforeTokens = ev.beforeTokens;
        if (ev.afterTokens) block.afterTokens = ev.afterTokens;
        if (ev.ts) block.finishedAt = ev.ts;
        if (ev.error) block.error = ev.error;
      }
      continue;
    }

    if (ev.type === 'status') {
      blocks.push({
        kind: 'status',
        key: `${turnId}:status:${ev.id || i}`,
        message: ev.message || '',
        ts: ev.ts || 0,
      });
    }
  }

  // Reconcile running commands and compaction blocks if turn already ended unexpectedly
  if (!isTurnActive) {
    for (const block of commandMap.values()) {
      if (block.running) {
        block.running = false;
      }
    }
    for (const block of compactionBlocks) {
      if (block.status === 'running') {
        block.status = 'completed';
      }
    }
  }

  return blocks;
}

function summarizeActivityItem(item) {
  if (!item) return '';
  if (item.kind === 'command') {
    const cmd = (item.command || '').split('\n')[0].trim() || '(命令)';
    const shortCmd = cmd.length > 56 ? `${cmd.slice(0, 56)}…` : cmd;
    return item.running ? `正在运行: ${shortCmd}` : `运行命令: ${shortCmd}`;
  }
  if (item.kind === 'file_change') {
    const verb = item.changeKind === 'create' ? '新建' : item.changeKind === 'delete' ? '删除' : '修改';
    return `${verb}文件: ${item.path || ''}`;
  }
  if (item.kind === 'thinking') {
    return item.streaming ? '正在思考...' : '思考过程';
  }
  if (item.kind === 'subagent') {
    return `子代理: ${item.label || 'subagent'}`;
  }
  if (item.kind === 'approval') {
    return `审批: ${item.summary || ''}`;
  }
  if (item.kind === 'status') {
    return item.message || '';
  }
  return '';
}

/**
 * Fold consecutive tool calls, thinking blocks, file changes, subagents, and status notes
 * into compact collapsible `activity_group` blocks while keeping assistant text and pending
 * approvals prominently visible. Also extracts the latest structured plan checklist.
 */
function collapseTurnBlocks(blocks = [], turnId = '', isTurnActive = false) {
  let latestPlan = null;
  const displayBlocks = [];
  let currentGroup = null;
  let groupIndex = 0;

  const isFoldable = (b) => {
    if (!b) return false;
    if (b.kind === 'text') return false;
    if (b.kind === 'thinking') return false;
    if (b.kind === 'compaction') return false;
    if (b.kind === 'agent_questions') return false;
    if (b.kind === 'approval' && (b.pending || b.approvalKind === 'user_input' || b.approvalKind === 'elicitation')) {
      return false;
    }
    return true;
  };

  const finalizeGroup = (group, isTrailing) => {
    const counts = {
      thinking: 0,
      commands: 0,
      runningCommands: 0,
      failedCommands: 0,
      files: 0,
      subagents: 0,
      statuses: 0,
      resolvedApprovals: 0,
    };
    let latestRunningItem = null;
    let minTs = Infinity;
    let maxTs = 0;
    for (const item of group.items) {
      const tStart = item.firstTs || item.ts || 0;
      const tEnd = item.lastTs || item.ts || tStart;
      if (tStart > 0 && tStart < minTs) minTs = tStart;
      if (tEnd > maxTs) maxTs = tEnd;
      if (item.kind === 'thinking') {
        counts.thinking += 1;
        if (item.streaming) latestRunningItem = item;
      } else if (item.kind === 'command') {
        counts.commands += 1;
        if (item.running) {
          counts.runningCommands += 1;
          latestRunningItem = item;
        } else if (item.exitCode !== null && item.exitCode !== undefined && item.exitCode !== 0) {
          counts.failedCommands += 1;
        }
      } else if (item.kind === 'file_change') {
        counts.files += 1;
      } else if (item.kind === 'subagent') {
        counts.subagents += 1;
        const st = String(item.status || '').toLowerCase();
        if (st === 'running' || st === 'inprogress' || st === 'in_progress') {
          latestRunningItem = item;
        }
      } else if (item.kind === 'approval') {
        counts.resolvedApprovals += 1;
      } else if (item.kind === 'status') {
        counts.statuses += 1;
      }
    }
    const lastItem = group.items[group.items.length - 1];
    group.counts = counts;
    group.isRunning = Boolean(
      counts.runningCommands > 0
      || (latestRunningItem && latestRunningItem.kind === 'subagent')
      || (isTurnActive && isTrailing)
    );
    group.hasError = counts.failedCommands > 0;
    group.latestAction = summarizeActivityItem(latestRunningItem || lastItem);
    group.durationMs = Number.isFinite(minTs) && maxTs >= minTs ? (maxTs - minTs) : 0;
  };

  for (const block of blocks) {
    if (!block) continue;
    if (block.kind === 'plan') {
      latestPlan = {
        explanation: block.explanation || '',
        steps: Array.isArray(block.steps) ? block.steps : [],
      };
      continue;
    }
    if (isFoldable(block)) {
      if (!currentGroup) {
        currentGroup = {
          kind: 'activity_group',
          key: `${turnId}:actgrp:${groupIndex}`,
          items: [],
          counts: null,
          isRunning: false,
          hasError: false,
          latestAction: '',
        };
        groupIndex += 1;
        displayBlocks.push(currentGroup);
      }
      currentGroup.items.push(block);
    } else {
      currentGroup = null;
      displayBlocks.push(block);
    }
  }

  for (let i = 0; i < displayBlocks.length; i += 1) {
    const b = displayBlocks[i];
    if (b.kind === 'activity_group') {
      finalizeGroup(b, i === displayBlocks.length - 1);
    }
  }

  return { plan: latestPlan, displayBlocks };
}

function computeCacheHitRate(inputTokens, cachedTokens) {
  const inp = Number(inputTokens);
  const cached = Number(cachedTokens);
  if (!Number.isFinite(inp) || !Number.isFinite(cached) || inp <= 0 || cached < 0) {
    return null;
  }
  return Math.min(100, Math.max(0, (cached / inp) * 100));
}

function formatCacheHitRate(inputTokens, cachedTokens) {
  const rate = computeCacheHitRate(inputTokens, cachedTokens);
  return rate === null ? '' : `${rate.toFixed(1)}%`;
}

function getThreadTelemetry(state) {
  const activeThread = getActiveThread(state);
  const turns = getActiveTurns(state);
  const subagentMap = new Map();
  const commandStates = new Map();
  const changedFiles = new Set();
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let contextWindow = 0;
  let lastTotalTokens = 0;
  let prevCum = null;
  let turnsCount = 0;
  let isCompacting = Boolean(activeThread?.compacting === true);

  for (const turn of turns) {
    const isCompactionTurn = turn.kind === 'compaction';
    if (!isCompactionTurn) {
      turnsCount += 1;
    } else if (turn.status === 'running') {
      isCompacting = true;
    }
    if (turn.usage) {
      const curIn = Number(turn.usage.inputTokens || 0);
      const curOut = Number(turn.usage.outputTokens || 0);
      const curCached = Number(turn.usage.cachedTokens || 0);
      const isCum = turn.usage.isCumulative === true;
      if (
        isCum &&
        prevCum &&
        curIn >= prevCum.inputTokens &&
        curOut >= prevCum.outputTokens &&
        curCached >= prevCum.cachedTokens
      ) {
        inputTokens += curIn - prevCum.inputTokens;
        outputTokens += curOut - prevCum.outputTokens;
        cachedTokens += curCached - prevCum.cachedTokens;
      } else {
        inputTokens += curIn;
        outputTokens += curOut;
        cachedTokens += curCached;
      }
      prevCum = isCum
        ? { inputTokens: curIn, outputTokens: curOut, cachedTokens: curCached }
        : null;
      if (turn.usage.contextWindow) contextWindow = Number(turn.usage.contextWindow);
      if (turn.usage.lastTotalTokens) lastTotalTokens = Number(turn.usage.lastTotalTokens);
    } else if (!isCompactionTurn) {
      prevCum = null;
    }
    const turnActive = turn.status === 'running' || turn.status === 'waiting_approval';
    let openCompactionCount = 0;
    for (const ev of turn.events || []) {
      if (!ev) continue;
      if (ev.type === 'compaction_start') {
        openCompactionCount += 1;
      } else if (ev.type === 'compaction_end') {
        openCompactionCount = Math.max(0, openCompactionCount - 1);
      } else if (ev.type === 'command_start') {
        commandStates.set(ev.callId || ev.id, 'running');
      } else if (ev.type === 'command_end') {
        commandStates.set(ev.callId || ev.id, ev.exitCode === 0 ? 'ok' : 'fail');
      } else if (ev.type === 'file_change' && ev.path) {
        changedFiles.add(ev.path);
      } else if (ev.type === 'subagent_update') {
        const agentThreadId = ev.agentThreadId
          || (Array.isArray(ev.receiverThreadIds) && ev.receiverThreadIds.length > 0 ? ev.receiverThreadIds[0] : '');
        // Skip pure coordination wait calls that do not identify a concrete subagent thread
        if (!agentThreadId && (ev.tool === 'wait' || ev.tool === 'wait_agent')) {
          continue;
        }
        const key = agentThreadId || ev.callId || ev.id;
        // If a v1 spawnAgent started with callId before receiverThreadIds arrived, merge and remove the placeholder
        let placeholder = null;
        if (agentThreadId && ev.callId && ev.callId !== agentThreadId && subagentMap.has(ev.callId)) {
          placeholder = subagentMap.get(ev.callId);
          subagentMap.delete(ev.callId);
        }
        const prev = subagentMap.get(key) || placeholder || {};
        const turnDone = turn.status === 'completed' || turn.status === 'aborted' || turn.status === 'failed';
        const stateFromMap = agentThreadId && ev.agentsStates && ev.agentsStates[agentThreadId]
          ? ev.agentsStates[agentThreadId].status
          : null;
        let derivedStatus = stateFromMap || ev.status || prev.status || 'running';
        if (ev.tool === 'subAgentActivity') {
          if (ev.kind === 'completed') derivedStatus = 'completed';
          else if (ev.kind === 'failed' || ev.kind === 'errored') derivedStatus = 'failed';
          else if (ev.kind === 'started' || ev.kind === 'interacted') {
            derivedStatus = turnDone ? 'completed' : 'running';
          }
        } else if (turnDone && (derivedStatus === 'inProgress' || derivedStatus === 'pendingInit' || derivedStatus === 'running')) {
          derivedStatus = 'completed';
        }
        const defaultLabel = agentThreadId ? `子代理 ${agentThreadId.slice(-6)}` : (ev.tool || '子代理');
        const nextLabel = ev.agentPath
          || (prev.label && prev.label !== 'spawnAgent' && prev.label !== 'wait' ? prev.label : '')
          || defaultLabel;
        subagentMap.set(key, {
          id: key,
          agentThreadId: agentThreadId || prev.agentThreadId || '',
          label: nextLabel,
          status: derivedStatus,
          model: ev.model || prev.model || null,
          reasoningEffort: ev.reasoningEffort || prev.reasoningEffort || null,
          prompt: ev.prompt || prev.prompt || '',
          kind: ev.kind || prev.kind || 'collab',
          ts: ev.ts || Date.now(),
        });
      }
    }
    if (turnActive && openCompactionCount > 0) {
      isCompacting = true;
    }
  }

  let runningCmds = 0;
  let okCmds = 0;
  let failCmds = 0;
  for (const st of commandStates.values()) {
    if (st === 'running') runningCmds += 1;
    else if (st === 'ok') okCmds += 1;
    else failCmds += 1;
  }

  return {
    turnsCount,
    isCompacting,
    subagents: Array.from(subagentMap.values()),
    commands: {
      total: commandStates.size,
      running: runningCmds,
      ok: okCmds,
      failed: failCmds,
    },
    filesChangedCount: changedFiles.size,
    usage: {
      inputTokens,
      outputTokens,
      cachedTokens,
      totalTokens: inputTokens + outputTokens,
      cacheHitRate: computeCacheHitRate(inputTokens, cachedTokens),
      contextWindow,
      lastTotalTokens,
    },
  };
}

global.CodexDeck = Object.assign(global.CodexDeck || {}, {
  PERMISSION_MODES,
  formatEffortLabel,
  getGoalStatusMeta,
  createAppStore,
  createEmptyDiffState,
  createEmptyFilePreview,
  getActiveProject,
  getActiveThread,
  getActiveTurns,
  getActivePendingApprovals,
  getPendingCountForThread,
  getSideChatKey,
  getActiveSideChatGroup,
  getActiveSideChat,
  hasAnyRunningSideChat,
  normalizeSideChatSession,
  normalizeSideChatGroup,
  computeCacheHitRate,
  formatCacheHitRate,
  getThreadTelemetry,
  canUseWorktree,
  getModelRecord,
  getEffectiveDefaultModelSlug,
  getReasoningEffortOptionsForModel,
  getSupportedEffortsForModel,
  getEffectiveDefaultReasoningEffort,
  getServiceTiersForModel,
  getEffectiveDefaultServiceTier,
  getEffectiveDefaultApprovalsReviewer,
  getPermissionProfileStatus,
  groupTurnEvents,
  collapseTurnBlocks,
});
})(typeof window !== 'undefined' ? window : globalThis);
