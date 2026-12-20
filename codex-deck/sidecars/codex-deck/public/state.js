/**
 * Central state store, selectors, and SSE reconciliation for Codex Deck.
 */
((global) => {
  'use strict';

const VALID_EFFORT_LABELS = {
  low: '低 (low)',
  medium: '中 (medium)',
  high: '高 (high)',
  xhigh: '极高 (xhigh)',
  max: '最大 (max)',
  ultra: '极限 (ultra)',
};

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

  const state = {
    authError: null,
    sseStatus: 'connecting', // 'connecting' | 'connected' | 'reconnecting'
    loading: true,
    codex: null,
    models: [],
    projects: [],
    threads: [],
    pendingApprovals: [],

    activeProjectId: null,
    activeThreadId: null, // null => new thread draft mode
    turnsByThread: new Map(),
    loadedThreads: new Set(),
    composerAttachments: [], // Array<{ path, name, isImage, size }>
    sideChatsByThread: new Map(), // key (threadId | '__draft__') -> { threadId, status, turns, sideProviderThreadId, forkedFromProviderThreadId }

    draft: {
      model: 'default',
      reasoningEffort: '',
      permissionMode: 'supervised',
      workspaceMode: 'direct',
    },

    layoutMode: 'wide', // 'wide' | 'narrow'
    sidebarOpen: false,
    sidebarCollapsed: false,
    diffDrawerOpen: false,
    rightPanelOpen: false,
    rightPanelUserToggled: false,
    rightPanelTab: 'side', // 'side' | 'diff' | 'subagent'
    openDropdown: null, // 'project' | 'model' | 'effort' | 'permission' | null
    showArchived: false,

    diff: {
      threadId: null,
      loading: false,
      error: null,
      data: null,
      actionBusy: false,
      actionResult: null,
      selectedFilePath: '',
    },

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
      state.loading = false;
      state.authError = null;
      state.codex = data?.codex || null;
      state.models = Array.isArray(data?.models) ? data.models : [];
      state.projects = Array.isArray(data?.projects) ? data.projects : [];
      state.threads = sortThreads(Array.isArray(data?.threads) ? data.threads : []);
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

      // Reconcile pending approvals for this thread from authoritative detail
      const otherApprovals = state.pendingApprovals.filter((a) => a.threadId !== detail.thread.id);
      const threadApprovals = Array.isArray(detail.pendingApprovals) ? detail.pendingApprovals : [];
      state.pendingApprovals = [...otherApprovals, ...threadApprovals];

      emit();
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
        const mergedEvents = mergeEvents(existing.events, turn.events);
        turns[idx] = { ...existing, ...turn, events: mergedEvents };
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

        case 'thread_deleted': {
          const { threadId } = payload;
          state.threads = state.threads.filter((t) => t.id !== threadId);
          state.turnsByThread.delete(threadId);
          state.loadedThreads.delete(threadId);
          state.pendingApprovals = state.pendingApprovals.filter((a) => a.threadId !== threadId);
          if (state.activeThreadId === threadId) {
            const nextThread = state.threads.find((t) => t.projectId === state.activeProjectId && !t.archived)
              || state.threads.find((t) => !t.archived)
              || null;
            state.activeThreadId = nextThread ? nextThread.id : null;
            state.diff = createEmptyDiffState();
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
          const { threadId, turnId, status, usage, finishedAt, error } = payload;
          if (!threadId || !turnId) break;
          const turns = state.turnsByThread.get(threadId);
          if (turns) {
            const turn = turns.find((t) => t.id === turnId);
            if (turn) {
              if (status) turn.status = status;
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
            state.sideChatsByThread.set(payload.threadId, {
              threadId: payload.threadId,
              sideProviderThreadId: payload.sideProviderThreadId || null,
              forkedFromProviderThreadId: payload.forkedFromProviderThreadId || null,
              status: payload.status || 'idle',
              turns: Array.isArray(payload.turns) ? payload.turns.map(cloneTurn) : [],
            });
            emit();
          }
          break;
        }

        case 'side_chat_event': {
          const { threadId, turnId, event } = payload || {};
          if (!threadId || !turnId || !event) break;
          const session = state.sideChatsByThread.get(threadId);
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
          const { threadId, turnId, status, finishedAt, error } = payload || {};
          if (!threadId || !turnId) break;
          const session = state.sideChatsByThread.get(threadId);
          if (session) {
            const turn = session.turns.find((t) => t.id === turnId);
            if (turn) {
              turn.status = status || 'completed';
              if (finishedAt) turn.finishedAt = finishedAt;
              if (error) turn.error = error;
            }
            session.status = status === 'failed' ? 'error' : 'idle';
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

function createEmptyDiffState() {
  return {
    threadId: null,
    loading: false,
    error: null,
    data: null,
    actionBusy: false,
    actionResult: null,
    selectedFilePath: '',
  };
}

function sortThreads(threads) {
  return [...threads].sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
}

function upsertThreadInList(state, thread) {
  const idx = state.threads.findIndex((t) => t.id === thread.id);
  if (idx >= 0) {
    state.threads[idx] = thread;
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

function getModelRecord(state, modelSlug) {
  const models = state.models || [];
  if (!models.length) return null;
  if (!modelSlug || modelSlug === 'default') {
    return models.find((m) => m.isDefault) || models[0];
  }
  return models.find((m) => m.model === modelSlug || m.id === modelSlug) || null;
}

function getSupportedEffortsForModel(state, modelSlug) {
  const record = getModelRecord(state, modelSlug);
  const rawList = record?.supportedReasoningEfforts;
  if (Array.isArray(rawList) && rawList.length > 0) {
    const out = [];
    for (const item of rawList) {
      const value = typeof item === 'string' ? item : item?.reasoningEffort;
      if (value && !out.includes(value)) {
        out.push(value);
      }
    }
    if (out.length > 0) return out;
  }
  return ['low', 'medium', 'high', 'xhigh'];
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

    if (ev.type === 'status') {
      blocks.push({
        kind: 'status',
        key: `${turnId}:status:${ev.id || i}`,
        message: ev.message || '',
        ts: ev.ts || 0,
      });
    }
  }

  // Reconcile running commands if turn already ended unexpectedly
  if (!isTurnActive) {
    for (const block of commandMap.values()) {
      if (block.running) {
        block.running = false;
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

function getThreadTelemetry(state) {
  const turns = getActiveTurns(state);
  const subagentMap = new Map();
  const commandStates = new Map();
  const changedFiles = new Set();
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let contextWindow = 0;
  let lastTotalTokens = 0;

  for (const turn of turns) {
    if (turn.usage) {
      inputTokens += Number(turn.usage.inputTokens || 0);
      outputTokens += Number(turn.usage.outputTokens || 0);
      cachedTokens += Number(turn.usage.cachedTokens || 0);
      if (turn.usage.contextWindow) contextWindow = Number(turn.usage.contextWindow);
      if (turn.usage.lastTotalTokens) lastTotalTokens = Number(turn.usage.lastTotalTokens);
    }
    for (const ev of turn.events || []) {
      if (!ev) continue;
      if (ev.type === 'command_start') {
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
    turnsCount: turns.length,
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
      contextWindow,
      lastTotalTokens,
    },
  };
}

global.CodexDeck = Object.assign(global.CodexDeck || {}, {
  PERMISSION_MODES,
  formatEffortLabel,
  createAppStore,
  createEmptyDiffState,
  getActiveProject,
  getActiveThread,
  getActiveTurns,
  getActivePendingApprovals,
  getPendingCountForThread,
  getThreadTelemetry,
  canUseWorktree,
  getModelRecord,
  getSupportedEffortsForModel,
  groupTurnEvents,
  collapseTurnBlocks,
});
})(typeof window !== 'undefined' ? window : globalThis);
