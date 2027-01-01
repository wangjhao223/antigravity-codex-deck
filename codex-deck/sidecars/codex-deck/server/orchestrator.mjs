import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import { listSlashCommands } from './commands.mjs';
import {
  createThreadWorktree,
  getWorktreeDiff,
  inspectGitRepo,
  mergeThreadWorktree,
  removeThreadWorktree,
} from './worktree.mjs';
import {
  browseDirectory as browseFsDirectory,
  isImageFilePath,
  pickNativeDirectory,
  pickNativeFiles,
  saveUploadedFile,
  searchWorkspaceFilesFallback,
} from './fs-picker.mjs';

const VALID_PERMISSION_MODES = new Set([
  'read-only',
  'supervised',
  'workspace-write',
  'full-access',
]);
const VALID_WORKSPACE_MODES = new Set(['direct', 'worktree']);
const VALID_APPROVALS_REVIEWERS = new Set(['user', 'auto_review', 'guardian_subagent']);
const DELTA_EVENT_TYPES = new Set(['text_delta', 'thinking_delta', 'command_output']);

function emptyCliSettings() {
  return { config: null, permissionProfiles: [], experimentalFeatures: [] };
}

function normalizeOptionalServiceTier(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val !== 'string') {
    throw httpError(400, 'serviceTier must be a string or null', 'INVALID_SERVICE_TIER');
  }
  return val.trim() || null;
}

function normalizeOptionalApprovalsReviewer(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val !== 'string') {
    throw httpError(400, 'approvalsReviewer must be a string or null', 'INVALID_APPROVALS_REVIEWER');
  }
  const trimmed = val.trim();
  if (!trimmed) return null;
  if (!VALID_APPROVALS_REVIEWERS.has(trimmed)) {
    throw httpError(400, `Invalid approvalsReviewer: ${val}`, 'INVALID_APPROVALS_REVIEWER');
  }
  return trimmed;
}

function httpError(statusCode, message, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function deriveTitle(text) {
  const singleLine = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!singleLine) return '新对话';
  return singleLine.slice(0, 48);
}

function assertExistingDirectory(dirPath) {
  let stat;
  try {
    stat = statSync(dirPath);
  } catch {
    throw httpError(400, `Directory does not exist: ${dirPath}`, 'PATH_NOT_FOUND');
  }
  if (!stat.isDirectory()) {
    throw httpError(400, `Path is not a directory: ${dirPath}`, 'NOT_A_DIRECTORY');
  }
}

export function createOrchestrator({ store, bus, provider, dataDir }) {
  const resolvedDataDir = dataDir ?? store.getDataDir();
  const activeTurns = new Map();
  const pendingApprovals = new Map();
  const sideChats = new Map(); // threadKey -> { threadId: threadKey, activeSideChatId: string, seq: number, sessions: Map<string, SideChatSession> }
  const threadGoals = new Map(); // threadId -> ThreadGoal | null
  const threadQueues = new Map(); // threadId -> QueuedTurnItem[]
  let shutdownPromise = null;

  function reconcileCompactionState() {
    const now = Date.now();
    const allThreads = store.listThreads({ includeArchived: true });
    for (const thread of allThreads) {
      if (thread.compacting) {
        store.saveThread({
          ...thread,
          compacting: false,
          updatedAt: now,
        });
      }
      const turns = store.getTurns(thread.id);
      for (const turn of turns) {
        if (
          turn.kind === 'compaction' &&
          (turn.status === 'running' || turn.compaction?.status === 'running')
        ) {
          store.updateTurn(
            thread.id,
            turn.id,
            (t) => {
              const finishedAt = t.compaction?.finishedAt ?? t.finishedAt ?? now;
              if (t.status === 'running') {
                t.status = 'aborted';
                t.finishedAt = finishedAt;
              }
              t.compaction = {
                ...(t.compaction || {}),
                status: 'aborted',
                finishedAt,
                ...(t.error ? { error: t.error } : {}),
              };
            },
            { defer: false }
          );
        }
      }
    }
  }

  reconcileCompactionState();

  function cloneQueueItem(item) {
    return {
      ...item,
      attachments: Array.isArray(item.attachments) ? item.attachments.map((a) => ({ ...a })) : [],
    };
  }

  function listQueue(threadId) {
    const items = threadQueues.get(threadId);
    if (!items || items.length === 0) return [];
    return items.map(cloneQueueItem);
  }

  function findLocalThreadIdByProviderId(providerThreadId) {
    if (!providerThreadId) return null;
    const match = store
      .listThreads({ includeArchived: true })
      .find((t) => t.providerThreadId === providerThreadId);
    return match ? match.id : null;
  }

  if (typeof provider?.setGlobalNotificationHandler === 'function') {
    provider.setGlobalNotificationHandler((msg) => {
      if (!msg || typeof msg !== 'object') return;
      const localThreadId = findLocalThreadIdByProviderId(msg.params?.threadId);
      if (!localThreadId) return;

      if (msg.method === 'thread/goal/updated') {
        const goal = msg.params?.goal && typeof msg.params.goal === 'object' ? msg.params.goal : null;
        threadGoals.set(localThreadId, goal);
        const existing = store.getThread(localThreadId);
        if (existing) {
          existing.goal = goal;
          store.saveThread(existing);
        }
        bus.broadcast('thread_goal_updated', { threadId: localThreadId, goal });
      } else if (msg.method === 'thread/goal/cleared') {
        threadGoals.set(localThreadId, null);
        const existing = store.getThread(localThreadId);
        if (existing) {
          existing.goal = null;
          store.saveThread(existing);
        }
        bus.broadcast('thread_goal_cleared', { threadId: localThreadId });
      } else if (msg.method === 'thread/tokenUsage/updated') {
        const usage = msg.params?.usage;
        if (!usage || typeof usage !== 'object') return;
        const turns = store.getTurns(localThreadId);
        const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
        if (!latestTurn) return;
        const updatedTurn = store.updateTurn(
          localThreadId,
          latestTurn.id,
          (t) => {
            t.usage = usage;
            if (t.kind === 'compaction') {
              const afterTok = Number(usage.lastTotalTokens || usage.totalTokens || 0);
              const existingMeta =
                t.compaction && typeof t.compaction === 'object' ? t.compaction : {};
              t.compaction = {
                ...existingMeta,
                ...(afterTok > 0 ? { afterTokens: afterTok } : {}),
                ...(usage.contextWindow > 0 ? { contextWindow: usage.contextWindow } : {}),
              };
            }
          },
          { defer: false }
        );
        if (updatedTurn) {
          bus.broadcast('turn_updated', {
            threadId: localThreadId,
            turnId: updatedTurn.id,
            ...(updatedTurn.kind ? { kind: updatedTurn.kind } : {}),
            status: updatedTurn.status,
            usage: updatedTurn.usage,
            ...(updatedTurn.compaction ? { compaction: updatedTurn.compaction } : {}),
            ...(updatedTurn.startedAt ? { startedAt: updatedTurn.startedAt } : {}),
            ...(updatedTurn.finishedAt ? { finishedAt: updatedTurn.finishedAt } : {}),
          });
        }
      }
    });
  }

  function normalizeAttachmentsInput(rawAttachments) {
    if (!Array.isArray(rawAttachments)) return [];
    const out = [];
    for (const item of rawAttachments) {
      if (!item || typeof item !== 'object' || typeof item.path !== 'string' || !item.path.trim()) continue;
      const absPath = resolve(item.path.trim());
      let size = typeof item.size === 'number' ? item.size : 0;
      try {
        const st = statSync(absPath);
        if (!st.isFile()) continue;
        size = st.size;
      } catch {
        continue;
      }
      out.push({
        path: absPath,
        name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : basename(absPath),
        isImage: Boolean(item.isImage) || isImageFilePath(absPath),
        size,
      });
    }
    return out;
  }

  function clearTurnApprovals(turnId) {
    for (const [approvalId, approval] of pendingApprovals.entries()) {
      if (approval.turnId === turnId) {
        pendingApprovals.delete(approvalId);
      }
    }
  }

  function clearThreadApprovals(threadId) {
    for (const [approvalId, approval] of pendingApprovals.entries()) {
      if (approval.threadId === threadId) {
        pendingApprovals.delete(approvalId);
      }
    }
  }

  function countRemainingTurnApprovals(turnId) {
    let count = 0;
    for (const approval of pendingApprovals.values()) {
      if (approval.turnId === turnId) count += 1;
    }
    return count;
  }

  function finalizeTurn(threadId, turnId, { status = 'completed', error, usage } = {}) {
    const active = activeTurns.get(threadId);
    if (!active || active.turnId !== turnId || active.settled) {
      return;
    }

    active.settled = true;
    activeTurns.delete(threadId);
    clearTurnApprovals(turnId);

    let finalStatus = status;
    if (finalStatus === 'interrupted') {
      finalStatus = 'aborted';
    } else if (active.abortRequested && finalStatus !== 'completed') {
      finalStatus = 'aborted';
    }
    if (!['completed', 'aborted', 'failed'].includes(finalStatus)) {
      finalStatus = 'completed';
    }

    const resolvedError = error || (finalStatus === 'failed' ? active.lastError : undefined);
    const finishedAt = Date.now();
    let synthesizedEndEvent = null;
    const updatedTurn = store.updateTurn(
      threadId,
      turnId,
      (t) => {
        t.status = finalStatus;
        t.finishedAt = finishedAt;
        if (resolvedError) t.error = resolvedError;
        if (usage) t.usage = usage;
        if (t.kind === 'compaction') {
          const prevMeta = t.compaction && typeof t.compaction === 'object' ? t.compaction : {};
          const afterTok = usage ? Number(usage.lastTotalTokens || usage.totalTokens || 0) : 0;
          t.compaction = {
            ...prevMeta,
            status: finalStatus,
            finishedAt,
            ...(afterTok > 0 ? { afterTokens: afterTok } : {}),
            ...(usage?.contextWindow > 0 ? { contextWindow: usage.contextWindow } : {}),
            ...(resolvedError ? { error: resolvedError } : { error: null }),
          };
          const hasEndEvent =
            Boolean(active.sawCompactionEnd) ||
            (Array.isArray(t.events) && t.events.some((ev) => ev?.type === 'compaction_end'));
          if (!hasEndEvent) {
            synthesizedEndEvent = {
              id: randomUUID(),
              ts: finishedAt,
              type: 'compaction_end',
              trigger: t.compaction.trigger || 'manual',
              status: finalStatus,
              ...(resolvedError ? { error: resolvedError } : {}),
            };
            if (!Array.isArray(t.events)) t.events = [];
            t.events.push(synthesizedEndEvent);
          }
        }
      },
      { defer: false }
    );

    if (synthesizedEndEvent) {
      bus.broadcast('turn_event', { threadId, turnId, event: synthesizedEndEvent });
    }

    const thread = store.getThread(threadId);
    let updatedThread = thread;
    if (thread) {
      thread.status = finalStatus === 'failed' ? 'error' : 'idle';
      thread.compacting = false;
      thread.updatedAt = finishedAt;
      updatedThread = store.saveThread(thread);
    }

    bus.broadcast('turn_updated', {
      threadId,
      turnId,
      ...(updatedTurn?.kind ? { kind: updatedTurn.kind } : {}),
      status: finalStatus,
      ...(updatedTurn?.usage ? { usage: updatedTurn.usage } : {}),
      ...(updatedTurn?.compaction ? { compaction: updatedTurn.compaction } : {}),
      finishedAt,
      ...(resolvedError ? { error: resolvedError } : {}),
    });

    if (updatedThread) {
      bus.broadcast('thread_updated', { thread: updatedThread });
    }

    if (finalStatus === 'completed') {
      const q = threadQueues.get(threadId);
      if (q && q.length > 0) {
        queueMicrotask(() => {
          const currentQueue = threadQueues.get(threadId);
          if (!currentQueue || currentQueue.length === 0) return;
          if (activeTurns.has(threadId)) return;
          const latestThread = store.getThread(threadId);
          if (
            !latestThread ||
            latestThread.status === 'running' ||
            latestThread.status === 'waiting_approval'
          ) {
            return;
          }
          const nextItem = currentQueue.shift();
          if (currentQueue.length === 0) {
            threadQueues.delete(threadId);
          }
          bus.broadcast('thread_queue_updated', { threadId, queue: listQueue(threadId) });
          startTurn(threadId, {
            prompt: nextItem.prompt,
            attachments: nextItem.attachments,
            model: nextItem.model,
            reasoningEffort: nextItem.reasoningEffort,
            serviceTier: nextItem.serviceTier,
            approvalsReviewer: nextItem.approvalsReviewer,
          }).catch(() => {
            // Errors are surfaced via startTurn/finalizeTurn events.
          });
        });
      }
    }
  }

  async function getCliSettings() {
    if (typeof provider.readCliSettings !== 'function') {
      return emptyCliSettings();
    }
    try {
      const settings = await provider.readCliSettings();
      if (!settings || typeof settings !== 'object') {
        return emptyCliSettings();
      }
      return {
        config: settings.config ?? null,
        permissionProfiles: Array.isArray(settings.permissionProfiles)
          ? settings.permissionProfiles
          : [],
        experimentalFeatures: Array.isArray(settings.experimentalFeatures)
          ? settings.experimentalFeatures
          : [],
        ...(settings.fetchedAt ? { fetchedAt: settings.fetchedAt } : {}),
      };
    } catch {
      return emptyCliSettings();
    }
  }

  async function setExperimentalFeature(name, enabled) {
    if (typeof name !== 'string' || !name.trim()) {
      throw httpError(400, 'name must be a non-empty string', 'INVALID_FEATURE_NAME');
    }
    if (typeof enabled !== 'boolean') {
      throw httpError(400, 'enabled must be a boolean', 'INVALID_FEATURE_ENABLED');
    }
    if (typeof provider.setExperimentalFeature !== 'function') {
      throw httpError(501, '当前驱动不支持动态切换实验特性', 'UNSUPPORTED');
    }
    const trimmed = name.trim();
    const targetEnabled = Boolean(enabled);
    await provider.setExperimentalFeature(trimmed, targetEnabled);
    const cliSettings = await getCliSettings();
    const updatedFeat = (cliSettings.experimentalFeatures || []).find((f) => f.name === trimmed);
    const actualEnabled = updatedFeat ? Boolean(updatedFeat.enabled) : targetEnabled;
    const applied = updatedFeat ? (actualEnabled === targetEnabled) : true;
    bus.broadcast('cli_settings_updated', { cliSettings });
    return {
      ok: true,
      name: trimmed,
      enabled: targetEnabled,
      actualEnabled,
      applied,
      stage: updatedFeat?.stage || null,
      cliSettings,
    };
  }

  async function getThreadGoal(threadId) {
    const thread = store.getThread(threadId);
    if (!thread) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }
    const cached = threadGoals.has(threadId) ? threadGoals.get(threadId) : (thread.goal ?? null);
    if (!thread.providerThreadId || typeof provider.getThreadGoal !== 'function') {
      return { goal: cached };
    }
    try {
      const goal = await provider.getThreadGoal({
        providerThreadId: thread.providerThreadId,
        cwd: thread.cwd,
      });
      const normalized = goal && typeof goal === 'object' ? goal : null;
      threadGoals.set(threadId, normalized);
      return { goal: normalized };
    } catch {
      return { goal: cached };
    }
  }

  async function setThreadGoal(threadId, { objective, status, tokenBudget } = {}) {
    const thread = store.getThread(threadId);
    if (!thread) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }

    const payload = {};
    if (objective !== undefined) {
      if (typeof objective !== 'string' || !objective.trim()) {
        throw httpError(400, 'objective must be a non-empty string', 'INVALID_GOAL_OBJECTIVE');
      }
      payload.objective = objective.trim();
    }
    if (status !== undefined) {
      if (typeof status !== 'string' || !status.trim()) {
        throw httpError(400, 'status must be a non-empty string', 'INVALID_GOAL_STATUS');
      }
      payload.status = status.trim();
    }
    if (tokenBudget !== undefined) {
      if (tokenBudget !== null && (typeof tokenBudget !== 'number' || !Number.isFinite(tokenBudget) || tokenBudget < 0)) {
        throw httpError(400, 'tokenBudget must be a non-negative number or null', 'INVALID_GOAL_BUDGET');
      }
      payload.tokenBudget = tokenBudget;
    }
    if (payload.objective === undefined && payload.status === undefined && payload.tokenBudget === undefined) {
      throw httpError(400, 'At least one of objective, status, or tokenBudget is required', 'INVALID_GOAL');
    }

    if (typeof provider.setThreadGoal !== 'function') {
      throw httpError(501, '当前驱动不支持持续目标模式 (Goals)', 'UNSUPPORTED');
    }

    let providerThreadId = thread.providerThreadId || null;
    if (!providerThreadId) {
      if (typeof provider.ensureProviderThread !== 'function') {
        throw httpError(501, '当前驱动不支持预创建会话线程', 'UNSUPPORTED');
      }
      const ensured = await provider.ensureProviderThread({
        cwd: thread.cwd,
        model: thread.model,
        permissionMode: thread.permissionMode,
        serviceTier: thread.serviceTier ?? null,
        approvalsReviewer: thread.approvalsReviewer ?? null,
      });
      providerThreadId = ensured?.providerThreadId;
      if (!providerThreadId) {
        throw httpError(500, 'Failed to initialize provider thread for goal', 'PROVIDER_THREAD_INIT_FAILED');
      }
      const latestForId = store.getThread(threadId) || thread;
      latestForId.providerThreadId = providerThreadId;
      latestForId.updatedAt = Date.now();
      const savedWithId = store.saveThread(latestForId);
      bus.broadcast('thread_updated', { thread: savedWithId });
    }

    const goal = await provider.setThreadGoal({
      providerThreadId,
      cwd: thread.cwd,
      ...payload,
    });
    const normalized = goal && typeof goal === 'object' ? goal : null;
    threadGoals.set(threadId, normalized);
    const latest = store.getThread(threadId);
    if (latest) {
      latest.goal = normalized;
      store.saveThread(latest);
    }
    bus.broadcast('thread_goal_updated', { threadId, goal: normalized });
    return { goal: normalized };
  }

  async function clearThreadGoal(threadId) {
    const thread = store.getThread(threadId);
    if (!thread) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }
    if (thread.providerThreadId) {
      if (typeof provider.clearThreadGoal !== 'function') {
        throw httpError(501, '当前驱动不支持持续目标模式 (Goals)', 'UNSUPPORTED');
      }
      await provider.clearThreadGoal({
        providerThreadId: thread.providerThreadId,
        cwd: thread.cwd,
      });
    }
    threadGoals.set(threadId, null);
    const latest = store.getThread(threadId);
    if (latest) {
      latest.goal = null;
      store.saveThread(latest);
    }
    bus.broadcast('thread_goal_cleared', { threadId });
    return { ok: true };
  }

  async function bootstrap() {
    const [codex, models, cliSettings] = await Promise.all([
      Promise.resolve(provider.getStatus()).catch((err) => ({
        available: false,
        mode: 'unavailable',
        error: err?.message || String(err),
      })),
      Promise.resolve(provider.listModels()).catch(() => []),
      getCliSettings(),
    ]);

    return {
      codex,
      models: Array.isArray(models) ? models : [],
      cliSettings,
      projects: store.listProjects(),
      threads: store.listThreads({ includeArchived: true }),
      pendingApprovals: Array.from(pendingApprovals.values()),
    };
  }

  async function addProject({ rootPath, name } = {}) {
    if (typeof rootPath !== 'string' || !rootPath.trim()) {
      throw httpError(400, 'rootPath is required', 'INVALID_PATH');
    }
    const rawPath = rootPath.trim();
    if (!isAbsolute(rawPath)) {
      throw httpError(400, 'rootPath must be an absolute path', 'INVALID_PATH');
    }
    const resolvedRoot = resolve(rawPath);
    assertExistingDirectory(resolvedRoot);

    const gitInfo = await inspectGitRepo(resolvedRoot);
    const now = Date.now();
    const existing = store
      .listProjects()
      .find((p) => resolve(p.rootPath) === resolvedRoot);

    let project;
    if (existing) {
      project = store.addProject({
        ...existing,
        name: typeof name === 'string' && name.trim() ? name.trim() : existing.name,
        rootPath: resolvedRoot,
        isGitRepo: gitInfo.isGitRepo,
        hasCommits: gitInfo.hasCommits,
        defaultBranch: gitInfo.defaultBranch ?? undefined,
        headBranch: gitInfo.headBranch ?? undefined,
        lastUsedAt: now,
      });
    } else {
      project = store.addProject({
        id: randomUUID(),
        name:
          (typeof name === 'string' && name.trim()) ||
          basename(resolvedRoot) ||
          resolvedRoot,
        rootPath: resolvedRoot,
        isGitRepo: gitInfo.isGitRepo,
        hasCommits: gitInfo.hasCommits,
        defaultBranch: gitInfo.defaultBranch ?? undefined,
        headBranch: gitInfo.headBranch ?? undefined,
        createdAt: now,
        lastUsedAt: now,
      });
    }

    bus.broadcast('project_updated', { projects: store.listProjects() });
    return project;
  }

  async function removeProject(id) {
    const existing = store.getProject(id);
    if (!existing) {
      throw httpError(404, 'Project not found', 'PROJECT_NOT_FOUND');
    }
    store.removeProject(id);
    bus.broadcast('project_updated', { projects: store.listProjects() });
    return { ok: true };
  }

  async function createThread({
    projectId,
    title,
    model = 'default',
    reasoningEffort = '',
    permissionMode = 'supervised',
    serviceTier = null,
    approvalsReviewer = null,
    workspaceMode = 'direct',
    initialPrompt,
    attachments = [],
  } = {}) {
    const project = store.getProject(projectId);
    if (!project) {
      throw httpError(404, 'Project not found', 'PROJECT_NOT_FOUND');
    }

    const resolvedPermissionMode = permissionMode || 'supervised';
    if (!VALID_PERMISSION_MODES.has(resolvedPermissionMode)) {
      throw httpError(400, `Invalid permissionMode: ${permissionMode}`, 'INVALID_PERMISSION_MODE');
    }

    const resolvedWorkspaceMode = workspaceMode || 'direct';
    if (!VALID_WORKSPACE_MODES.has(resolvedWorkspaceMode)) {
      throw httpError(400, `Invalid workspaceMode: ${workspaceMode}`, 'INVALID_WORKSPACE_MODE');
    }

    const resolvedServiceTier = normalizeOptionalServiceTier(serviceTier);
    const resolvedApprovalsReviewer = normalizeOptionalApprovalsReviewer(approvalsReviewer);

    const threadId = randomUUID();
    let cwd = project.rootPath;
    let worktreePath;
    let worktreeBranch;

    if (resolvedWorkspaceMode === 'worktree') {
      const wt = await createThreadWorktree({
        projectRootPath: project.rootPath,
        threadId,
        dataDir: resolvedDataDir,
      });
      cwd = wt.worktreePath;
      worktreePath = wt.worktreePath;
      worktreeBranch = wt.branch;
    }

    const promptText = typeof initialPrompt === 'string' ? initialPrompt : '';
    const normalizedAttachments = normalizeAttachmentsInput(attachments);
    const hasInitialPrompt = promptText.trim().length > 0 || normalizedAttachments.length > 0;
    const derivedTitle =
      typeof title === 'string' && title.trim()
        ? title.trim()
        : promptText.trim()
          ? deriveTitle(promptText)
          : normalizedAttachments.length > 0
            ? deriveTitle(`文件: ${normalizedAttachments[0].name}`)
            : '新对话';

    const now = Date.now();
    const thread = store.saveThread({
      id: threadId,
      projectId: project.id,
      title: derivedTitle,
      providerId: provider.id || 'codex',
      model: typeof model === 'string' && model.trim() ? model.trim() : 'default',
      reasoningEffort: typeof reasoningEffort === 'string' ? reasoningEffort.trim() : '',
      permissionMode: resolvedPermissionMode,
      serviceTier: resolvedServiceTier,
      approvalsReviewer: resolvedApprovalsReviewer,
      workspaceMode: resolvedWorkspaceMode,
      cwd,
      ...(worktreePath ? { worktreePath, worktreeBranch } : {}),
      status: 'idle',
      archived: false,
      createdAt: now,
      updatedAt: now,
    });

    store.touchProject(project.id);
    bus.broadcast('thread_updated', { thread });

    if (hasInitialPrompt) {
      const { turnId } = await startTurn(thread.id, {
        prompt: promptText,
        attachments: normalizedAttachments,
      });
      return { thread: store.getThread(thread.id), turnId };
    }

    return { thread };
  }

  function getThreadDetail(id) {
    const thread = store.getThread(id);
    if (!thread) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }
    const turns = store.getTurns(id);
    const threadApprovals = Array.from(pendingApprovals.values()).filter(
      (a) => a.threadId === id
    );
    const goal = threadGoals.has(id) ? threadGoals.get(id) : (thread.goal ?? null);
    return { thread, turns, pendingApprovals: threadApprovals, goal, queue: listQueue(id) };
  }

  function updateThread(id, patch = {}) {
    const existing = store.getThread(id);
    if (!existing) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }

    const next = { ...existing };

    if (patch.title !== undefined) {
      if (typeof patch.title !== 'string' || !patch.title.trim()) {
        throw httpError(400, 'title must be a non-empty string', 'INVALID_TITLE');
      }
      next.title = patch.title.trim();
    }

    if (patch.archived !== undefined) {
      if (typeof patch.archived !== 'boolean') {
        throw httpError(400, 'archived must be a boolean', 'INVALID_ARCHIVED');
      }
      next.archived = patch.archived;
    }

    if (patch.model !== undefined) {
      if (typeof patch.model !== 'string') {
        throw httpError(400, 'model must be a string', 'INVALID_MODEL');
      }
      next.model = patch.model.trim() || 'default';
    }

    if (patch.reasoningEffort !== undefined) {
      if (typeof patch.reasoningEffort !== 'string') {
        throw httpError(400, 'reasoningEffort must be a string', 'INVALID_REASONING_EFFORT');
      }
      next.reasoningEffort = patch.reasoningEffort.trim();
    }

    if (patch.permissionMode !== undefined) {
      if (!VALID_PERMISSION_MODES.has(patch.permissionMode)) {
        throw httpError(
          400,
          `Invalid permissionMode: ${patch.permissionMode}`,
          'INVALID_PERMISSION_MODE'
        );
      }
      next.permissionMode = patch.permissionMode;
    }

    if (patch.serviceTier !== undefined) {
      next.serviceTier = normalizeOptionalServiceTier(patch.serviceTier);
    }

    if (patch.approvalsReviewer !== undefined) {
      next.approvalsReviewer = normalizeOptionalApprovalsReviewer(patch.approvalsReviewer);
    }

    next.updatedAt = Date.now();
    const updated = store.saveThread(next);
    bus.broadcast('thread_updated', { thread: updated });
    return updated;
  }

  async function deleteThread(id, { removeWorktree = false } = {}) {
    const existing = store.getThread(id);
    if (!existing) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }

    const active = activeTurns.get(id);
    if (active && !active.settled) {
      active.abortRequested = true;
      active.settled = true;
      activeTurns.delete(id);
      try {
        await provider.abortTurn({
          thread: existing,
          providerTurnId: active.providerTurnId,
        });
      } catch {
        // Best-effort abort before deletion.
      }
    }

    clearThreadApprovals(id);

    if (removeWorktree && existing.workspaceMode === 'worktree' && existing.worktreePath) {
      const project = store.getProject(existing.projectId);
      if (project) {
        await removeThreadWorktree({
          projectRootPath: project.rootPath,
          worktreePath: existing.worktreePath,
          branch: existing.worktreeBranch,
        }).catch(() => {});
      }
    }

    await cleanupThreadSideChats(id);
    threadGoals.delete(id);
    threadQueues.delete(id);
    store.deleteThread(id);
    bus.broadcast('thread_deleted', { threadId: id });
    return { ok: true };
  }

  async function startTurn(
    threadId,
    { prompt, skills, attachments, reviewTarget, model, reasoningEffort, serviceTier, approvalsReviewer } = {}
  ) {
    const thread = store.getThread(threadId);
    if (!thread) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }

    const normalizedAttachments = normalizeAttachmentsInput(attachments);
    const promptStr = typeof prompt === 'string' ? prompt : '';
    if (!promptStr.trim() && normalizedAttachments.length === 0) {
      throw httpError(400, 'prompt or attachments is required', 'EMPTY_PROMPT');
    }

    if (
      activeTurns.has(threadId) ||
      thread.status === 'running' ||
      thread.status === 'waiting_approval'
    ) {
      throw httpError(409, 'Thread already has a turn in progress', 'THREAD_BUSY');
    }

    const turnId = randomUUID();
    const now = Date.now();
    const turn = {
      id: turnId,
      threadId,
      prompt: promptStr,
      ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
      status: 'running',
      startedAt: now,
      events: [],
    };

    const nextThread = {
      ...thread,
      ...(typeof model === 'string' && model.trim() ? { model: model.trim() } : {}),
      ...(typeof reasoningEffort === 'string' && reasoningEffort.trim()
        ? { reasoningEffort: reasoningEffort.trim() }
        : {}),
      ...(serviceTier !== undefined ? { serviceTier: normalizeOptionalServiceTier(serviceTier) } : {}),
      ...(approvalsReviewer !== undefined
        ? { approvalsReviewer: normalizeOptionalApprovalsReviewer(approvalsReviewer) }
        : {}),
      title: thread.title === '新对话'
        ? deriveTitle(promptStr.trim() || `文件: ${normalizedAttachments[0]?.name || '附件'}`)
        : thread.title,
      status: 'running',
      updatedAt: now,
    };

    const savedThread = store.saveThread(nextThread);
    store.touchProject(thread.projectId);
    const savedTurn = store.appendTurn(threadId, turn);

    const active = {
      threadId,
      turnId,
      providerTurnId: null,
      abortRequested: false,
      startCompleted: false,
      settled: false,
      lastError: null,
    };
    activeTurns.set(threadId, active);

    bus.broadcast('turn_started', { threadId, turn: savedTurn });
    bus.broadcast('thread_updated', { thread: savedThread });

    const invokeProvider = () =>
      provider.startTurn({
        thread: savedThread,
        turnId,
        prompt: promptStr,
        ...(Array.isArray(skills) && skills.length > 0 ? { skills } : {}),
        ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
        ...(reviewTarget ? { reviewTarget } : {}),
        onProviderThreadId(providerThreadId) {
          if (!providerThreadId) return;
          const latest = store.getThread(threadId);
          if (!latest) return;
          latest.providerThreadId = providerThreadId;
          latest.updatedAt = Date.now();
          const updated = store.saveThread(latest);
          bus.broadcast('thread_updated', { thread: updated });
        },
        onProviderTurnId(providerTurnId) {
          if (!providerTurnId || active.settled) return;
          active.providerTurnId = providerTurnId;
          store.updateTurn(threadId, turnId, { providerTurnId }, { defer: false });
          if (active.abortRequested) {
            const latest = store.getThread(threadId) || savedThread;
            Promise.resolve(
              provider.abortTurn({ thread: latest, providerTurnId })
            ).catch(() => {});
          }
        },
        onEvent(rawEvent) {
          if (active.settled || !rawEvent) return;
          const event = {
            id: rawEvent.id || randomUUID(),
            ts: rawEvent.ts ?? Date.now(),
            ...rawEvent,
          };
          const defer = DELTA_EVENT_TYPES.has(event.type);
          store.updateTurn(
            threadId,
            turnId,
            (t) => {
              if (!Array.isArray(t.events)) t.events = [];
              t.events.push(event);
            },
            { defer }
          );
          bus.broadcast('turn_event', { threadId, turnId, event });
        },
        onUsage(usage) {
          if (active.settled || !usage) return;
          store.updateTurn(
            threadId,
            turnId,
            (t) => {
              t.usage = usage;
            },
            { defer: true }
          );
        },
        onApprovalRequest(req) {
          if (active.settled || !req) return;
          const approvalId = req.approvalId || randomUUID();
          const nowTs = Date.now();
          const approval = {
            approvalId,
            threadId,
            turnId,
            kind: req.kind || 'command',
            summary: req.summary || 'Approval required',
            detail: req.detail ?? null,
            createdAt: nowTs,
          };
          pendingApprovals.set(approvalId, approval);

          const event = {
            id: randomUUID(),
            ts: nowTs,
            type: 'approval_request',
            approvalId,
            kind: approval.kind,
            summary: approval.summary,
            detail: approval.detail,
          };

          store.updateTurn(
            threadId,
            turnId,
            (t) => {
              t.status = 'waiting_approval';
              if (!Array.isArray(t.events)) t.events = [];
              t.events.push(event);
            },
            { defer: false }
          );

          const latest = store.getThread(threadId);
          let updatedThread = latest;
          if (latest) {
            latest.status = 'waiting_approval';
            latest.updatedAt = nowTs;
            updatedThread = store.saveThread(latest);
          }

          bus.broadcast('approval_requested', approval);
          bus.broadcast('turn_event', { threadId, turnId, event });
          if (updatedThread) {
            bus.broadcast('thread_updated', { thread: updatedThread });
          }
        },
        onApprovalResolved({ approvalId, decision = 'external' } = {}) {
          if (!approvalId) return;
          const approval = pendingApprovals.get(approvalId);
          if (!approval) return;
          pendingApprovals.delete(approvalId);

          const nowTs = Date.now();
          const event = {
            id: randomUUID(),
            ts: nowTs,
            type: 'approval_resolved',
            approvalId,
            decision,
          };

          const stillWaiting = countRemainingTurnApprovals(approval.turnId) > 0;
          const isStillActiveTurn = !active.settled && active.turnId === approval.turnId;

          store.updateTurn(
            approval.threadId,
            approval.turnId,
            (t) => {
              if (!Array.isArray(t.events)) t.events = [];
              t.events.push(event);
              if (isStillActiveTurn && !stillWaiting) {
                t.status = 'running';
              }
            },
            { defer: false }
          );

          const latest = store.getThread(approval.threadId);
          let updatedThread = latest;
          if (latest && isStillActiveTurn && !stillWaiting) {
            latest.status = 'running';
            latest.updatedAt = nowTs;
            updatedThread = store.saveThread(latest);
          }

          bus.broadcast('approval_resolved', {
            approvalId,
            threadId: approval.threadId,
            turnId: approval.turnId,
            decision,
          });
          bus.broadcast('turn_event', { threadId: approval.threadId, turnId: approval.turnId, event });
          if (updatedThread) {
            bus.broadcast('thread_updated', { thread: updatedThread });
          }
        },
        onDone(result = {}) {
          finalizeTurn(threadId, turnId, result);
        },
        onError(err) {
          if (active.settled) return;
          const message = err?.message || String(err || 'Provider error');
          active.lastError = message;
          store.updateTurn(
            threadId,
            turnId,
            (t) => {
              t.error = message;
            },
            { defer: true }
          );
        },
      });

    try {
      Promise.resolve(invokeProvider())
        .then(async () => {
          active.startCompleted = true;
          if (active.abortRequested && !active.settled) {
            const latest = store.getThread(threadId) || savedThread;
            const res = await provider
              .abortTurn({ thread: latest, providerTurnId: active.providerTurnId })
              .catch(() => ({ ok: false }));
            if (!active.settled && res?.ok === false) {
              finalizeTurn(threadId, turnId, { status: 'aborted' });
            }
          }
        })
        .catch((err) => {
          active.startCompleted = true;
          const message = err?.message || String(err || 'Failed to start turn');
          finalizeTurn(threadId, turnId, { status: 'failed', error: message });
        });
    } catch (err) {
      active.startCompleted = true;
      const message = err?.message || String(err || 'Failed to start turn');
      finalizeTurn(threadId, turnId, { status: 'failed', error: message });
    }

    return { turnId, turn: savedTurn };
  }

  async function steerTurn(threadId, { text } = {}) {
    const thread = store.getThread(threadId);
    if (!thread) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }
    if (typeof text !== 'string' || !text.trim()) {
      throw httpError(400, 'text is required', 'EMPTY_STEER_TEXT');
    }

    const active = activeTurns.get(threadId);
    if (!active || active.settled) {
      throw httpError(409, 'Thread has no active running turn', 'NO_ACTIVE_TURN');
    }

    try {
      await provider.steerTurn({
        thread,
        providerTurnId: active.providerTurnId,
        text: text.trim(),
      });
    } catch (err) {
      if (!err.statusCode && /not supported|unsupported|fallback/i.test(err.message || '')) {
        err.statusCode = 501;
      }
      throw err;
    }

    const event = {
      id: randomUUID(),
      ts: Date.now(),
      type: 'status',
      message: `已发送纠偏指令: ${text.trim()}`,
    };

    store.updateTurn(
      threadId,
      active.turnId,
      (t) => {
        if (!Array.isArray(t.events)) t.events = [];
        t.events.push(event);
      },
      { defer: false }
    );
    bus.broadcast('turn_event', { threadId, turnId: active.turnId, event });
    return { ok: true };
  }

  function getThreadQueue(threadId) {
    const thread = store.getThread(threadId);
    if (!thread) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }
    return { threadId, queue: listQueue(threadId) };
  }

  async function enqueueTurn(threadId, payload = {}) {
    const thread = store.getThread(threadId);
    if (!thread) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }

    const promptStr = String(payload?.prompt || '').trim();
    const rawAttachments = Array.isArray(payload?.attachments) ? payload.attachments : [];
    if (!promptStr && rawAttachments.length === 0) {
      throw httpError(400, 'prompt or attachments is required', 'EMPTY_PROMPT');
    }

    const item = {
      id: randomUUID(),
      prompt: promptStr,
      attachments: rawAttachments.map((a) => (a && typeof a === 'object' ? { ...a } : a)),
      model: payload?.model || undefined,
      reasoningEffort: payload?.reasoningEffort ?? undefined,
      serviceTier: payload?.serviceTier ?? undefined,
      approvalsReviewer: payload?.approvalsReviewer ?? undefined,
      createdAt: Date.now(),
    };

    const existingQueue = threadQueues.get(threadId) || [];
    const isRunning =
      activeTurns.has(threadId) ||
      thread.status === 'running' ||
      thread.status === 'waiting_approval';

    if (!isRunning && existingQueue.length === 0) {
      await startTurn(threadId, {
        prompt: item.prompt,
        attachments: item.attachments,
        model: item.model,
        reasoningEffort: item.reasoningEffort,
        serviceTier: item.serviceTier,
        approvalsReviewer: item.approvalsReviewer,
      });
      return {
        threadId,
        item: cloneQueueItem(item),
        queue: [],
        startedImmediately: true,
      };
    }

    existingQueue.push(item);
    threadQueues.set(threadId, existingQueue);
    const queue = listQueue(threadId);
    bus.broadcast('thread_queue_updated', { threadId, queue });
    return {
      threadId,
      item: cloneQueueItem(item),
      queue,
    };
  }

  function removeQueuedTurn(threadId, itemId) {
    const thread = store.getThread(threadId);
    if (!thread) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }
    const items = threadQueues.get(threadId);
    if (!items || items.length === 0) {
      return { threadId, removed: false, queue: [] };
    }
    const idx = items.findIndex((entry) => entry.id === itemId);
    if (idx === -1) {
      return { threadId, removed: false, queue: listQueue(threadId) };
    }
    items.splice(idx, 1);
    if (items.length === 0) {
      threadQueues.delete(threadId);
    }
    const queue = listQueue(threadId);
    bus.broadcast('thread_queue_updated', { threadId, queue });
    return { threadId, removed: true, queue };
  }

  async function steerQueuedTurn(threadId, itemId) {
    const thread = store.getThread(threadId);
    if (!thread) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }
    const items = threadQueues.get(threadId);
    const idx = items ? items.findIndex((entry) => entry.id === itemId) : -1;
    if (idx === -1) {
      throw httpError(404, 'Queued turn item not found', 'QUEUE_ITEM_NOT_FOUND');
    }

    const item = items[idx];
    const isRunning =
      activeTurns.has(threadId) ||
      thread.status === 'running' ||
      thread.status === 'waiting_approval';

    if (isRunning && !item.prompt) {
      throw httpError(400, 'Cannot steer an empty prompt item', 'EMPTY_STEER_TEXT');
    }

    items.splice(idx, 1);
    if (items.length === 0) {
      threadQueues.delete(threadId);
    }
    const queue = listQueue(threadId);
    bus.broadcast('thread_queue_updated', { threadId, queue });

    if (isRunning) {
      await steerTurn(threadId, { text: item.prompt });
      return {
        threadId,
        item: cloneQueueItem(item),
        queue,
        steered: true,
      };
    }

    await startTurn(threadId, {
      prompt: item.prompt,
      attachments: item.attachments,
      model: item.model,
      reasoningEffort: item.reasoningEffort,
      serviceTier: item.serviceTier,
      approvalsReviewer: item.approvalsReviewer,
    });
    return {
      threadId,
      item: cloneQueueItem(item),
      queue,
      started: true,
    };
  }

  async function abortTurn(threadId) {
    const thread = store.getThread(threadId);
    if (!thread) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }

    const active = activeTurns.get(threadId);
    if (!active || active.settled) {
      return { ok: true };
    }

    active.abortRequested = true;
    const res = await provider.abortTurn({
      thread,
      providerTurnId: active.providerTurnId,
    });
    if (active.startCompleted && !active.settled && res?.ok === false) {
      finalizeTurn(threadId, active.turnId, { status: 'aborted' });
    }
    return { ok: true };
  }

  function summarizeResolvedAnswers(approval, decision, { answers, content } = {}) {
    if (decision !== 'allow') return null;
    if (approval.kind === 'user_input' && answers && typeof answers === 'object') {
      const questions = Array.isArray(approval.detail?.questions) ? approval.detail.questions : [];
      const qMap = new Map(questions.map((q) => [q.id, q]));
      const parts = [];
      for (const [qId, rawVal] of Object.entries(answers)) {
        const q = qMap.get(qId);
        const list = Array.isArray(rawVal)
          ? rawVal.map((v) => String(v)).filter(Boolean)
          : rawVal && typeof rawVal === 'object' && Array.isArray(rawVal.answers)
            ? rawVal.answers.map((v) => String(v)).filter(Boolean)
            : rawVal !== undefined && rawVal !== null && String(rawVal).length > 0
              ? [String(rawVal)]
              : [];
        if (list.length === 0) continue;
        const displayVal = q?.isSecret ? '••••••' : list.join(', ');
        const label = q?.header || q?.question || qId;
        parts.push(questions.length > 1 ? `${label}: ${displayVal}` : displayVal);
      }
      return parts.length > 0 ? parts.join(' · ') : null;
    }
    if (approval.kind === 'elicitation' && content && typeof content === 'object') {
      const entries = Object.entries(content)
        .filter(([, v]) => v !== undefined && v !== null && String(v).length > 0)
        .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
      return entries.length > 0 ? entries.join(' · ') : null;
    }
    return null;
  }

  async function resolveApproval(approvalId, body = {}) {
    const rawDecision = body?.decision;
    const decision =
      rawDecision === 'submit'
        ? 'allow'
        : rawDecision === 'cancel'
          ? 'deny'
          : rawDecision;
    if (decision !== 'allow' && decision !== 'deny') {
      throw httpError(400, "decision must be 'allow' or 'deny'", 'INVALID_DECISION');
    }

    const approval = pendingApprovals.get(approvalId);
    if (!approval) {
      throw httpError(404, 'Pending approval not found', 'APPROVAL_NOT_FOUND');
    }

    const responsePayload = {};
    if (body?.answers && typeof body.answers === 'object') {
      responsePayload.answers = body.answers;
    }
    if (body && 'content' in body) {
      responsePayload.content = body.content;
    }

    const handled = await provider.respondApproval(approvalId, decision, responsePayload);
    if (handled === false) {
      pendingApprovals.delete(approvalId);
      throw httpError(409, 'Approval request is no longer active', 'APPROVAL_EXPIRED');
    }

    pendingApprovals.delete(approvalId);
    const now = Date.now();
    const answerSummary = summarizeResolvedAnswers(approval, decision, responsePayload);
    const event = {
      id: randomUUID(),
      ts: now,
      type: 'approval_resolved',
      approvalId,
      decision,
      ...(answerSummary ? { answerSummary } : {}),
    };

    const stillWaiting = countRemainingTurnApprovals(approval.turnId) > 0;
    const active = activeTurns.get(approval.threadId);
    const isStillActiveTurn = Boolean(active && active.turnId === approval.turnId && !active.settled);

    store.updateTurn(
      approval.threadId,
      approval.turnId,
      (t) => {
        if (!Array.isArray(t.events)) t.events = [];
        t.events.push(event);
        if (isStillActiveTurn && !stillWaiting) {
          t.status = 'running';
        }
      },
      { defer: false }
    );

    const thread = store.getThread(approval.threadId);
    let updatedThread = thread;
    if (thread && isStillActiveTurn && !stillWaiting) {
      thread.status = 'running';
      thread.updatedAt = now;
      updatedThread = store.saveThread(thread);
    }

    bus.broadcast('approval_resolved', {
      approvalId,
      threadId: approval.threadId,
      turnId: approval.turnId,
      decision,
      ...(answerSummary ? { answerSummary } : {}),
    });
    bus.broadcast('turn_event', {
      threadId: approval.threadId,
      turnId: approval.turnId,
      event,
    });
    if (updatedThread) {
      bus.broadcast('thread_updated', { thread: updatedThread });
    }

    return { ok: true, approvalId, decision, ...(answerSummary ? { answerSummary } : {}) };
  }

  async function getThreadDiff(threadId) {
    const thread = store.getThread(threadId);
    if (!thread) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }
    return getWorktreeDiff(thread.cwd);
  }

  async function mergeWorktree(threadId, { mode = 'merge', cleanup = false } = {}) {
    const thread = store.getThread(threadId);
    if (!thread) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }
    if (thread.workspaceMode !== 'worktree' || !thread.worktreePath || !thread.worktreeBranch) {
      throw httpError(400, 'Thread is not using a git worktree', 'NOT_WORKTREE_THREAD');
    }
    if (activeTurns.has(threadId)) {
      throw httpError(409, 'Cannot merge worktree while turn is running', 'THREAD_BUSY');
    }

    const project = store.getProject(thread.projectId);
    if (!project) {
      throw httpError(404, 'Project not found', 'PROJECT_NOT_FOUND');
    }

    const result = await mergeThreadWorktree({
      projectRootPath: project.rootPath,
      worktreePath: thread.worktreePath,
      branch: thread.worktreeBranch,
      mode,
    });

    if (result.ok && cleanup) {
      const cleanRes = await removeThreadWorktree({
        projectRootPath: project.rootPath,
        worktreePath: thread.worktreePath,
        branch: thread.worktreeBranch,
      });
      if (cleanRes.ok) {
        const nextThread = {
          ...thread,
          workspaceMode: 'direct',
          cwd: project.rootPath,
          updatedAt: Date.now(),
        };
        delete nextThread.worktreePath;
        delete nextThread.worktreeBranch;
        const saved = store.saveThread(nextThread);
        bus.broadcast('thread_updated', { thread: saved });
      }
    }

    return result;
  }

  async function cleanupWorktree(threadId) {
    const thread = store.getThread(threadId);
    if (!thread) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }
    if (thread.workspaceMode !== 'worktree' && !thread.worktreePath && !thread.worktreeBranch) {
      throw httpError(400, 'Thread does not have an active worktree', 'NOT_WORKTREE_THREAD');
    }
    if (activeTurns.has(threadId)) {
      throw httpError(409, 'Cannot cleanup worktree while turn is running', 'THREAD_BUSY');
    }

    const project = store.getProject(thread.projectId);
    if (!project) {
      throw httpError(404, 'Project not found', 'PROJECT_NOT_FOUND');
    }

    const cleanRes = await removeThreadWorktree({
      projectRootPath: project.rootPath,
      worktreePath: thread.worktreePath,
      branch: thread.worktreeBranch,
    });
    if (!cleanRes.ok) {
      throw httpError(500, cleanRes.error || 'Failed to cleanup worktree', 'WORKTREE_CLEANUP_FAILED');
    }

    const nextThread = {
      ...thread,
      workspaceMode: 'direct',
      cwd: project.rootPath,
      updatedAt: Date.now(),
    };
    delete nextThread.worktreePath;
    delete nextThread.worktreeBranch;
    const saved = store.saveThread(nextThread);
    bus.broadcast('thread_updated', { thread: saved });
    return { ok: true };
  }

  async function restartProvider() {
    const now = Date.now();
    const snapshot = Array.from(activeTurns.values());

    await Promise.all(
      snapshot.map(async (active) => {
        active.abortRequested = true;
        active.settled = true;
        activeTurns.delete(active.threadId);

        const thread = store.getThread(active.threadId);
        try {
          await provider.abortTurn?.({
            thread,
            providerTurnId: active.providerTurnId,
          });
        } catch {
          // Ignore provider errors during restart.
        }

        store.updateTurn(
          active.threadId,
          active.turnId,
          (t) => {
            if (t.status === 'running' || t.status === 'waiting_approval') {
              t.status = 'aborted';
              t.finishedAt = now;
            }
            if (t.kind === 'compaction') {
              t.compaction = {
                ...(t.compaction || {}),
                status: 'aborted',
                finishedAt: now,
              };
            }
          },
          { defer: false }
        );

        if (thread) {
          thread.status = 'idle';
          thread.compacting = false;
          thread.updatedAt = now;
          store.saveThread(thread);
        }
      })
    );

    for (const group of sideChats.values()) {
      for (const session of group.sessions.values()) {
        if (session.active) {
          session.active.abortRequested = true;
          session.active.settled = true;
          session.active = null;
          session.status = 'idle';
        }
        session.sideProviderThreadId = null;
        session.forkedFromProviderThreadId = null;
      }
    }

    pendingApprovals.clear();
    store.flushAll();

    if (typeof provider.restart === 'function') {
      await provider.restart();
    } else {
      await provider.shutdown?.();
    }

    const data = await bootstrap();
    bus.broadcast('provider_restarted', {
      codex: data.codex,
      ts: Date.now(),
    });
    return {
      ok: true,
      codex: data.codex,
      models: data.models,
    };
  }

  async function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      const now = Date.now();
      const snapshot = Array.from(activeTurns.values());

      await Promise.all(
        snapshot.map(async (active) => {
          active.abortRequested = true;
          active.settled = true;
          activeTurns.delete(active.threadId);

          const thread = store.getThread(active.threadId);
          try {
            await provider.abortTurn?.({
              thread,
              providerTurnId: active.providerTurnId,
            });
          } catch {
            // Ignore provider errors during shutdown.
          }

          store.updateTurn(
            active.threadId,
            active.turnId,
            (t) => {
              if (t.status === 'running' || t.status === 'waiting_approval') {
                t.status = 'aborted';
                t.finishedAt = now;
              }
            },
            { defer: false }
          );

          if (thread) {
            thread.status = 'idle';
            thread.updatedAt = now;
            store.saveThread(thread);
          }
        })
      );

      const sideCleanupTasks = [];
      for (const group of sideChats.values()) {
        for (const session of group.sessions.values()) {
          sideCleanupTasks.push(cleanupSideChatSession(session));
        }
      }
      await Promise.all(sideCleanupTasks);

      pendingApprovals.clear();
      await provider.shutdown?.();
      store.flushAll();
      bus.closeAll();
    })();
    return shutdownPromise;
  }

  async function browseDirectory({ path: dirPath = '', showHidden = false } = {}) {
    return browseFsDirectory({ dirPath, showHidden });
  }

  async function pickDirectory({ initialPath = '' } = {}) {
    return pickNativeDirectory({ initialPath });
  }

  async function pickFiles({ initialPath = '' } = {}) {
    return pickNativeFiles({ initialPath });
  }

  async function uploadFile({ name, base64, mimeType } = {}) {
    return saveUploadedFile({ dataDir: resolvedDataDir, name, base64, mimeType });
  }

  async function searchWorkspaceFiles({ root = '', query = '' } = {}) {
    const resolvedRoot = typeof root === 'string' && root.trim() ? resolve(root.trim()) : '';
    if (!resolvedRoot) return { files: [] };
    if (typeof provider.fuzzyFileSearch === 'function') {
      const files = await provider.fuzzyFileSearch({ root: resolvedRoot, query }).catch(() => []);
      if (files.length > 0 || !query) {
        return { files };
      }
    }
    return { files: searchWorkspaceFilesFallback({ root: resolvedRoot, query, limit: 20 }) };
  }

  function normalizeSideChatTitle(raw) {
    if (typeof raw !== 'string') return '';
    return raw.trim().replace(/\s+/g, ' ').slice(0, 28);
  }

  function normalizeSideChatModel(raw) {
    if (raw === null || raw === undefined || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === 'inherit') return null;
    return trimmed;
  }

  function normalizeSideChatEffort(raw) {
    if (raw === null || raw === undefined || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === 'inherit' || trimmed === 'persistent') return null;
    return trimmed;
  }

  function createSideChatSession(group, { title = '', model = null, reasoningEffort = null } = {}) {
    const now = Date.now();
    const id = `sc_${randomUUID().slice(0, 8)}`;
    group.seq += 1;
    const session = {
      id,
      threadId: group.threadId,
      title: normalizeSideChatTitle(title),
      model: normalizeSideChatModel(model),
      reasoningEffort: normalizeSideChatEffort(reasoningEffort),
      sideProviderThreadId: null,
      forkedFromProviderThreadId: null,
      status: 'idle',
      turns: [],
      active: null,
      createdAt: now,
      updatedAt: now,
    };
    group.sessions.set(id, session);
    return session;
  }

  function serializeSideChatSession(session) {
    return {
      id: session.id,
      sideChatId: session.id,
      threadId: session.threadId,
      title: session.title,
      model: session.model,
      reasoningEffort: session.reasoningEffort,
      sideProviderThreadId: session.sideProviderThreadId,
      forkedFromProviderThreadId: session.forkedFromProviderThreadId,
      status: session.status,
      turns: Array.isArray(session.turns) ? [...session.turns] : [],
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
  }

  function serializeSideChatGroup(group, preferredSideChatId = null) {
    if (!group.sessions.size) {
      const initial = createSideChatSession(group);
      group.activeSideChatId = initial.id;
    }
    const active =
      (preferredSideChatId && group.sessions.get(preferredSideChatId)) ||
      (group.activeSideChatId && group.sessions.get(group.activeSideChatId)) ||
      group.sessions.values().next().value;
    const activeSerialized = serializeSideChatSession(active);
    return {
      threadId: group.threadId,
      activeSideChatId: active.id,
      sideChatId: active.id,
      sessions: Array.from(group.sessions.values()).map(serializeSideChatSession),
      // Backwards-compatible top-level mirrors of active session:
      title: active.title,
      model: active.model,
      reasoningEffort: active.reasoningEffort,
      sideProviderThreadId: active.sideProviderThreadId,
      forkedFromProviderThreadId: active.forkedFromProviderThreadId,
      status: active.status,
      turns: activeSerialized.turns,
    };
  }

  function getOrCreateSideChatGroup(threadId) {
    const key = threadId || '__draft__';
    let group = sideChats.get(key);
    if (!group) {
      group = {
        threadId: key,
        activeSideChatId: null,
        seq: 0,
        sessions: new Map(),
      };
      const initial = createSideChatSession(group);
      group.activeSideChatId = initial.id;
      sideChats.set(key, group);
    } else if (group.sessions.size === 0) {
      const initial = createSideChatSession(group);
      group.activeSideChatId = initial.id;
    }
    return group;
  }

  async function abortSideChatSession(session) {
    if (!session || !session.active || session.active.settled) {
      return { ok: true };
    }
    session.active.abortRequested = true;
    await provider.abortSideTurn?.({
      sideProviderThreadId: session.sideProviderThreadId,
      providerTurnId: session.active.providerTurnId,
    }).catch(() => {});
    return { ok: true };
  }

  async function cleanupSideChatSession(session) {
    if (!session) return;
    if (session.active && !session.active.settled) {
      await abortSideChatSession(session);
      if (session.active) {
        session.active.settled = true;
        session.active = null;
      }
      session.status = 'idle';
    }
    if (session.sideProviderThreadId) {
      const sideProviderThreadId = session.sideProviderThreadId;
      session.sideProviderThreadId = null;
      session.forkedFromProviderThreadId = null;
      await provider.closeSideThread?.({ sideProviderThreadId }).catch(() => {});
    }
  }

  async function cleanupThreadSideChats(threadId) {
    const key = threadId || '__draft__';
    const group = sideChats.get(key);
    if (!group) return;
    sideChats.delete(key);
    await Promise.all(
      Array.from(group.sessions.values()).map((session) => cleanupSideChatSession(session))
    );
  }

  function getSideChat(threadId, { sideChatId = null } = {}) {
    const group = getOrCreateSideChatGroup(threadId);
    return serializeSideChatGroup(group, sideChatId);
  }

  function createSideChat(threadId, { title = '', model = null, reasoningEffort = null } = {}) {
    const key = threadId || '__draft__';
    if (key !== '__draft__' && !store.getThread(key)) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }
    const group = getOrCreateSideChatGroup(key);
    const session = createSideChatSession(group, { title, model, reasoningEffort });
    group.activeSideChatId = session.id;
    const payload = serializeSideChatGroup(group);
    bus.broadcast('side_chat_updated', payload);
    return { sideChatId: session.id, sideChat: payload };
  }

  function updateSideChat(threadId, sideChatId, { title, model, reasoningEffort, select = false } = {}) {
    const key = threadId || '__draft__';
    const group = sideChats.get(key);
    const session = sideChatId ? group?.sessions.get(sideChatId) : null;
    if (!session) {
      throw httpError(404, 'Side chat not found', 'SIDE_CHAT_NOT_FOUND');
    }
    if (typeof title === 'string') {
      session.title = normalizeSideChatTitle(title);
    }
    if (model !== undefined) {
      session.model = normalizeSideChatModel(model);
    }
    if (reasoningEffort !== undefined) {
      session.reasoningEffort = normalizeSideChatEffort(reasoningEffort);
    }
    if (select === true) {
      group.activeSideChatId = sideChatId;
    }
    session.updatedAt = Date.now();
    bus.broadcast('side_chat_updated', serializeSideChatGroup(group));
    return serializeSideChatGroup(group, sideChatId);
  }

  async function deleteSideChat(threadId, sideChatId) {
    const key = threadId || '__draft__';
    const group = sideChats.get(key);
    if (!group) {
      return serializeSideChatGroup(getOrCreateSideChatGroup(key));
    }
    const session = sideChatId ? group.sessions.get(sideChatId) : null;
    if (!session) {
      return serializeSideChatGroup(group);
    }
    await cleanupSideChatSession(session);
    group.sessions.delete(sideChatId);
    if (group.sessions.size === 0) {
      const fresh = createSideChatSession(group);
      group.activeSideChatId = fresh.id;
    } else if (group.activeSideChatId === sideChatId) {
      const remainingIds = Array.from(group.sessions.keys());
      group.activeSideChatId = remainingIds[remainingIds.length - 1];
    }
    const payload = serializeSideChatGroup(group);
    bus.broadcast('side_chat_updated', payload);
    return payload;
  }

  async function startSideChatTurn(
    threadId,
    {
      sideChatId = null,
      prompt = '',
      attachments = [],
      cwd: fallbackCwd = '',
      model: fallbackModel = 'default',
      modelOverride = undefined,
      reasoningEffort: fallbackEffort = '',
      reasoningEffortOverride = undefined,
    } = {}
  ) {
    const key = threadId || '__draft__';
    const mainThread = key !== '__draft__' ? store.getThread(key) : null;
    if (key !== '__draft__' && !mainThread) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }

    const normalizedAttachments = normalizeAttachmentsInput(attachments);
    const promptStr = typeof prompt === 'string' ? prompt : '';
    if (!promptStr.trim() && normalizedAttachments.length === 0) {
      throw httpError(400, 'prompt is required', 'EMPTY_PROMPT');
    }

    if (typeof provider.startSideTurn !== 'function') {
      throw httpError(501, '当前兼容模式不支持原生侧边聊天', 'UNSUPPORTED');
    }

    const group = getOrCreateSideChatGroup(key);
    let session;
    if (sideChatId) {
      session = group.sessions.get(sideChatId);
      if (!session) {
        throw httpError(404, 'Side chat not found', 'SIDE_CHAT_NOT_FOUND');
      }
    } else {
      session =
        (group.activeSideChatId && group.sessions.get(group.activeSideChatId)) ||
        group.sessions.values().next().value;
    }

    if (session.status === 'running' || (session.active && !session.active.settled)) {
      throw httpError(409, '侧边聊天正在回复中，请稍候或先中止', 'SIDE_CHAT_BUSY');
    }

    group.activeSideChatId = session.id;
    const turnId = randomUUID();
    const now = Date.now();
    if (!session.title && promptStr.trim()) {
      session.title = normalizeSideChatTitle(promptStr);
    }
    const turn = {
      id: turnId,
      prompt: promptStr,
      ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
      status: 'running',
      startedAt: now,
      events: [],
    };
    session.turns.push(turn);
    session.status = 'running';
    session.updatedAt = now;

    const active = {
      turnId,
      providerTurnId: null,
      settled: false,
      lastError: null,
    };
    session.active = active;

    bus.broadcast('side_chat_updated', serializeSideChatGroup(group));

    const finalizeSideTurn = (result = {}) => {
      if (active.settled) return;
      active.settled = true;
      if (session.active === active) {
        session.active = null;
      }
      const finishedAt = Date.now();
      const status = result.status || 'completed';
      turn.status = status;
      turn.finishedAt = finishedAt;
      if (result.error || active.lastError) {
        turn.error = result.error || active.lastError;
      }
      session.status = status === 'failed' ? 'error' : 'idle';
      session.updatedAt = finishedAt;
      bus.broadcast('side_chat_done', {
        threadId: key,
        sideChatId: session.id,
        turnId,
        status,
        finishedAt,
        ...(turn.error ? { error: turn.error } : {}),
      });
      bus.broadcast('side_chat_updated', serializeSideChatGroup(group));
    };

    const parentProviderThreadId = mainThread?.providerThreadId || null;
    const effectiveCwd = mainThread?.cwd || fallbackCwd || store.listProjects()[0]?.rootPath || null;
    const resolvedModelOverride = normalizeSideChatModel(modelOverride);
    const resolvedEffortOverride = normalizeSideChatEffort(reasoningEffortOverride);
    const effectiveModel = resolvedModelOverride || session.model || mainThread?.model || fallbackModel || 'default';
    const rawEffectiveEffort = resolvedEffortOverride || session.reasoningEffort || mainThread?.reasoningEffort || fallbackEffort || '';
    const effectiveEffort = rawEffectiveEffort === 'persistent' ? 'medium' : rawEffectiveEffort;

    Promise.resolve(
      provider.startSideTurn({
        parentProviderThreadId: session.sideProviderThreadId ? null : parentProviderThreadId,
        sideProviderThreadId: session.sideProviderThreadId,
        cwd: effectiveCwd,
        model: effectiveModel,
        reasoningEffort: effectiveEffort,
        prompt: promptStr,
        attachments: normalizedAttachments,
        onSideProviderThreadId(sideId) {
          if (!sideId || active.settled) return;
          session.sideProviderThreadId = sideId;
          if (!session.forkedFromProviderThreadId && parentProviderThreadId) {
            session.forkedFromProviderThreadId = parentProviderThreadId;
          }
          session.updatedAt = Date.now();
          bus.broadcast('side_chat_updated', serializeSideChatGroup(group));
        },
        onProviderTurnId(providerTurnId) {
          if (providerTurnId && !active.settled) {
            active.providerTurnId = providerTurnId;
          }
        },
        onEvent(rawEvent) {
          if (active.settled || !rawEvent) return;
          const event = {
            id: rawEvent.id || randomUUID(),
            ts: rawEvent.ts ?? Date.now(),
            ...rawEvent,
          };
          turn.events.push(event);
          session.updatedAt = event.ts;
          bus.broadcast('side_chat_event', { threadId: key, sideChatId: session.id, turnId, event });
        },
        onUsage(usage) {
          if (!active.settled && usage) {
            turn.usage = usage;
          }
        },
        onDone(result) {
          finalizeSideTurn(result);
        },
        onError(err) {
          if (active.settled) return;
          active.lastError = err?.message || String(err || 'Side chat error');
        },
      })
    ).catch((err) => {
      finalizeSideTurn({ status: 'failed', error: err?.message || String(err || 'Failed to start side chat') });
    });

    return { turnId, sideChatId: session.id, sideChat: serializeSideChatGroup(group) };
  }

  async function abortSideChatTurn(threadId, { sideChatId = null } = {}) {
    const key = threadId || '__draft__';
    const group = sideChats.get(key);
    if (!group) return { ok: true };
    const session = sideChatId
      ? group.sessions.get(sideChatId)
      : group.activeSideChatId
        ? group.sessions.get(group.activeSideChatId)
        : group.sessions.values().next().value;
    return abortSideChatSession(session);
  }

  async function resetSideChat(threadId, { sideChatId = null } = {}) {
    const key = threadId || '__draft__';
    const group = getOrCreateSideChatGroup(key);
    const session = sideChatId
      ? group.sessions.get(sideChatId)
      : group.activeSideChatId
        ? group.sessions.get(group.activeSideChatId)
        : group.sessions.values().next().value;
    if (session) {
      await cleanupSideChatSession(session);
      session.turns = [];
      session.title = '';
      session.sideProviderThreadId = null;
      session.forkedFromProviderThreadId = null;
      session.status = 'idle';
      session.updatedAt = Date.now();
    }
    const fresh = serializeSideChatGroup(group);
    bus.broadcast('side_chat_updated', fresh);
    return fresh;
  }

  async function getSubagentDetail(agentThreadId) {
    if (typeof agentThreadId !== 'string' || !agentThreadId.trim()) {
      throw httpError(400, 'agentThreadId is required', 'INVALID_SUBAGENT_ID');
    }
    if (typeof provider.readExternalThread !== 'function') {
      throw httpError(501, '当前驱动不支持查看子代理详情', 'UNSUPPORTED');
    }
    return provider.readExternalThread({ threadId: agentThreadId.trim(), includeTurns: true });
  }

  async function listSkills({ cwd = '', forceReload = false } = {}) {
    const skills = typeof provider.listSkills === 'function'
      ? await provider.listSkills({ cwd, forceReload }).catch(() => [])
      : [];
    return { skills };
  }

  async function listCommands({ cwd = '', forceReload = false } = {}) {
    return listSlashCommands({ provider, cwd, forceReload });
  }

  async function listPlugins() {
    const plugins = typeof provider.listPlugins === 'function'
      ? await provider.listPlugins().catch(() => [])
      : [];
    return { plugins };
  }

  async function listMcpServers({ threadId = null } = {}) {
    let providerThreadId = null;
    if (threadId) {
      const t = store.getThread(threadId);
      providerThreadId = t?.providerThreadId || null;
    }
    const servers = typeof provider.listMcpServers === 'function'
      ? await provider.listMcpServers({ threadId: providerThreadId }).catch(() => [])
      : [];
    return { servers };
  }

  async function compactThread(threadId) {
    const thread = store.getThread(threadId);
    if (!thread) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }
    if (
      activeTurns.has(threadId) ||
      thread.status === 'running' ||
      thread.status === 'waiting_approval'
    ) {
      throw httpError(409, '对话正在执行中，请等待本轮完成后再压缩上下文', 'TURN_ALREADY_RUNNING');
    }
    if (!thread.providerThreadId) {
      throw httpError(400, '当前对话尚未启动 Codex 会话，无需压缩', 'NO_PROVIDER_THREAD');
    }
    if (typeof provider.compactThread !== 'function') {
      throw httpError(501, '当前驱动不支持 /compact 上下文压缩', 'UNSUPPORTED');
    }

    const existingTurns = store.getTurns(threadId);
    let beforeTokens = 0;
    let contextWindow = 0;
    for (let i = existingTurns.length - 1; i >= 0; i -= 1) {
      const usage = existingTurns[i]?.usage;
      if (!usage) continue;
      if (beforeTokens <= 0) {
        const tok = Number(usage.lastTotalTokens || usage.totalTokens || 0);
        if (tok > 0) beforeTokens = tok;
      }
      if (contextWindow <= 0) {
        const cw = Number(usage.contextWindow || 0);
        if (cw > 0) contextWindow = cw;
      }
      if (beforeTokens > 0 && contextWindow > 0) break;
    }

    const now = Date.now();
    const turnId = randomUUID();
    const startEvent = {
      id: randomUUID(),
      ts: now,
      type: 'compaction_start',
      trigger: 'manual',
      ...(beforeTokens > 0 ? { beforeTokens } : {}),
    };
    const compactionMeta = {
      trigger: 'manual',
      status: 'running',
      beforeTokens: beforeTokens > 0 ? beforeTokens : null,
      afterTokens: null,
      contextWindow: contextWindow > 0 ? contextWindow : null,
      startedAt: now,
      finishedAt: null,
      error: null,
    };
    const turn = {
      id: turnId,
      threadId,
      kind: 'compaction',
      prompt: '',
      model: thread.model || 'default',
      status: 'running',
      startedAt: now,
      events: [startEvent],
      compaction: compactionMeta,
    };

    const savedThread = store.saveThread({
      ...thread,
      status: 'running',
      compacting: true,
      updatedAt: now,
    });
    const savedTurn = store.appendTurn(threadId, turn);

    let latestCompaction = { ...compactionMeta };
    const active = {
      threadId,
      turnId,
      isCompaction: true,
      providerTurnId: null,
      abortRequested: false,
      startCompleted: false,
      settled: false,
      lastError: null,
      sawCompactionEnd: false,
    };
    activeTurns.set(threadId, active);

    bus.broadcast('turn_started', { threadId, turn: savedTurn });
    bus.broadcast('thread_updated', { thread: savedThread });

    try {
      await provider.compactThread({
        thread: savedThread,
        turnId,
        onProviderTurnId(providerTurnId) {
          if (!providerTurnId || active.settled) return;
          active.providerTurnId = providerTurnId;
          store.updateTurn(threadId, turnId, { providerTurnId }, { defer: false });
          if (active.abortRequested) {
            const latest = store.getThread(threadId) || savedThread;
            Promise.resolve(
              provider.abortTurn({ thread: latest, providerTurnId })
            ).catch(() => {});
          }
        },
        onEvent(rawEvent) {
          if (active.settled || !rawEvent) return;
          if (rawEvent.type === 'compaction_start') return;
          let event;
          if (rawEvent.type === 'compaction_end') {
            active.sawCompactionEnd = true;
            const afterTokens = Number(latestCompaction.afterTokens || 0);
            event = {
              id: rawEvent.id || randomUUID(),
              ts: rawEvent.ts ?? Date.now(),
              ...rawEvent,
              trigger: 'manual',
              ...(beforeTokens > 0 ? { beforeTokens } : {}),
              ...(afterTokens > 0 ? { afterTokens } : {}),
            };
          } else {
            event = {
              id: rawEvent.id || randomUUID(),
              ts: rawEvent.ts ?? Date.now(),
              ...rawEvent,
            };
          }
          const defer = DELTA_EVENT_TYPES.has(event.type);
          store.updateTurn(
            threadId,
            turnId,
            (t) => {
              if (!Array.isArray(t.events)) t.events = [];
              t.events.push(event);
            },
            { defer }
          );
          bus.broadcast('turn_event', { threadId, turnId, event });
        },
        onUsage(usage) {
          if (active.settled || !usage) return;
          const afterTok = Number(usage.lastTotalTokens || usage.totalTokens || 0);
          const cw = Number(usage.contextWindow || 0);
          const updatedTurn = store.updateTurn(
            threadId,
            turnId,
            (t) => {
              t.usage = usage;
              const prevMeta =
                t.compaction && typeof t.compaction === 'object' ? t.compaction : latestCompaction;
              t.compaction = {
                ...prevMeta,
                ...(afterTok > 0 ? { afterTokens: afterTok } : {}),
                ...(cw > 0 ? { contextWindow: cw } : {}),
              };
              latestCompaction = { ...t.compaction };
            },
            { defer: false }
          );
          bus.broadcast('turn_updated', {
            threadId,
            turnId,
            kind: 'compaction',
            status: updatedTurn?.status || 'running',
            usage,
            compaction: updatedTurn?.compaction || latestCompaction,
            startedAt: now,
          });
        },
        onDone(result = {}) {
          finalizeTurn(threadId, turnId, result);
        },
        onError(err) {
          if (active.settled) return;
          const message = err?.message || String(err || 'Provider error');
          active.lastError = message;
          store.updateTurn(
            threadId,
            turnId,
            (t) => {
              t.error = message;
            },
            { defer: false }
          );
        },
      });
    } catch (err) {
      active.startCompleted = true;
      const message = err?.message || String(err || '上下文压缩启动失败');
      finalizeTurn(threadId, turnId, { status: 'failed', error: message });
      throw err;
    }

    active.startCompleted = true;
    if (active.abortRequested && !active.settled) {
      const latest = store.getThread(threadId) || savedThread;
      const res = await provider
        .abortTurn({ thread: latest, providerTurnId: active.providerTurnId })
        .catch(() => ({ ok: false }));
      if (!active.settled && res?.ok === false) {
        finalizeTurn(threadId, turnId, { status: 'aborted' });
      }
    }

    const latestThread = store.getThread(threadId) || savedThread;
    const latestTurn = store.getTurns(threadId).find((t) => t.id === turnId) || savedTurn;
    return { ok: true, turnId, turn: latestTurn, thread: latestThread };
  }

  async function revertThread(threadId, { turnId = null, steps = 1 } = {}) {
    const thread = store.getThread(threadId);
    if (!thread) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }
    if (activeTurns.has(threadId) || thread.status === 'running' || thread.status === 'waiting_approval') {
      throw httpError(409, '对话正在执行中，请等待完成或中止后再回退', 'THREAD_BUSY');
    }
    const turns = store.getTurns(threadId);
    if (turns.length === 0) {
      throw httpError(400, '当前对话还没有可回退的轮次', 'NO_TURNS_TO_REVERT');
    }

    let targetIdx = -1;
    if (typeof turnId === 'string' && turnId.trim()) {
      targetIdx = turns.findIndex((t) => t.id === turnId.trim());
      if (targetIdx < 0) {
        throw httpError(404, '未找到要回退的目标轮次', 'TURN_NOT_FOUND');
      }
    } else {
      const count = Math.max(1, Math.floor(Number(steps) || 1));
      const realTurnIndices = [];
      for (let i = 0; i < turns.length; i += 1) {
        if (turns[i]?.kind !== 'compaction') {
          realTurnIndices.push(i);
        }
      }
      if (realTurnIndices.length > 0) {
        const pick = Math.max(0, realTurnIndices.length - count);
        targetIdx = realTurnIndices[pick];
      } else {
        targetIdx = Math.max(0, turns.length - count);
      }
    }

    const targetTurn = turns[targetIdx];
    if (thread.providerThreadId) {
      let providerTargetIdx = targetIdx;
      if (targetTurn.kind === 'compaction' && !targetTurn.providerTurnId) {
        providerTargetIdx = -1;
        for (let i = targetIdx + 1; i < turns.length; i += 1) {
          if (turns[i]?.providerTurnId || turns[i]?.kind !== 'compaction') {
            providerTargetIdx = i;
            break;
          }
        }
      }
      if (providerTargetIdx >= 0) {
        if (typeof provider.revertThread !== 'function') {
          throw httpError(501, '当前驱动不支持对话回退撤销', 'UNSUPPORTED');
        }
        const providerTarget = turns[providerTargetIdx];
        const providerTurnIndex = turns
          .slice(0, providerTargetIdx)
          .filter((t) => t.kind !== 'compaction').length;
        await provider.revertThread({
          thread,
          beforeTurnId: providerTarget.providerTurnId || null,
          turnIndex: providerTurnIndex,
        });
      }
    }

    const remainingTurns = turns.slice(0, targetIdx);
    const savedTurns = store.saveTurns(threadId, remainingTurns);
    const savedThread = store.saveThread({
      ...thread,
      status: 'idle',
      updatedAt: Date.now(),
    });

    const revertedSummary = {
      id: targetTurn.id,
      prompt: targetTurn.prompt || '',
      attachments: Array.isArray(targetTurn.attachments) ? targetTurn.attachments : [],
    };
    const removedCount = turns.length - targetIdx;

    bus.broadcast('thread_reverted', {
      thread: savedThread,
      turns: savedTurns,
      revertedTurn: revertedSummary,
      removedCount,
    });
    bus.broadcast('thread_updated', { thread: savedThread });

    return {
      thread: savedThread,
      turns: savedTurns,
      revertedTurn: revertedSummary,
      removedCount,
    };
  }

  async function forkThread(threadId, { turnId = null, title = '' } = {}) {
    const thread = store.getThread(threadId);
    if (!thread) {
      throw httpError(404, 'Thread not found', 'THREAD_NOT_FOUND');
    }
    if (activeTurns.has(threadId) || thread.status === 'running' || thread.status === 'waiting_approval') {
      throw httpError(409, '对话正在执行中，请等待完成或中止后再创建分支', 'THREAD_BUSY');
    }

    const turns = store.getTurns(threadId);
    let targetIdx = turns.length - 1;
    if (typeof turnId === 'string' && turnId.trim()) {
      targetIdx = turns.findIndex((t) => t.id === turnId.trim());
      if (targetIdx < 0) {
        throw httpError(404, '未找到用于创建分支的目标轮次', 'TURN_NOT_FOUND');
      }
    }

    const isHistoricalCut = targetIdx >= 0 && targetIdx < turns.length - 1;
    let newProviderThreadId = null;
    if (thread.providerThreadId) {
      if (typeof provider.forkThread !== 'function') {
        throw httpError(501, '当前驱动不支持持久化分支', 'UNSUPPORTED');
      }
      let forkTurnId = null;
      let forkTurnIndex = null;
      if (isHistoricalCut) {
        let forkIdx = targetIdx;
        if (turns[forkIdx]?.kind === 'compaction' && !turns[forkIdx]?.providerTurnId) {
          forkIdx = -1;
          for (let i = targetIdx - 1; i >= 0; i -= 1) {
            if (turns[i]?.providerTurnId) {
              forkIdx = i;
              break;
            }
          }
          if (forkIdx < 0) {
            for (let i = targetIdx - 1; i >= 0; i -= 1) {
              if (turns[i]?.kind !== 'compaction') {
                forkIdx = i;
                break;
              }
            }
          }
        }
        if (forkIdx >= 0) {
          forkTurnId = turns[forkIdx]?.providerTurnId || null;
          forkTurnIndex = turns
            .slice(0, forkIdx)
            .filter((t) => t.kind !== 'compaction').length;
        }
      }
      const forkRes = await provider.forkThread({
        thread,
        lastTurnId: forkTurnId,
        turnIndex: forkTurnIndex,
      });
      newProviderThreadId = forkRes?.providerThreadId || null;
    }

    const now = Date.now();
    const newThreadId = randomUUID();
    const customTitle = typeof title === 'string' ? title.trim() : '';
    const baseTitle = (thread.title || '新对话').replace(/\s*·\s*分支(?:\s*\d+)?$/, '');
    const branchTitle = customTitle || `${baseTitle} · 分支`;

    const branchThread = store.saveThread({
      id: newThreadId,
      projectId: thread.projectId,
      title: branchTitle,
      cwd: thread.cwd,
      workspaceMode: 'direct',
      worktreePath: null,
      worktreeBranch: null,
      baseBranch: thread.baseBranch || null,
      providerThreadId: newProviderThreadId,
      forkedFromThreadId: thread.id,
      forkedFromTitle: thread.title || '原对话',
      forkedAtTurnId: targetIdx >= 0 ? turns[targetIdx].id : null,
      model: thread.model || 'default',
      reasoningEffort: thread.reasoningEffort || '',
      permissionMode: thread.permissionMode || 'supervised',
      serviceTier: thread.serviceTier ?? null,
      approvalsReviewer: thread.approvalsReviewer ?? null,
      archived: false,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
    });
    store.touchProject(thread.projectId);

    const copiedTurns = targetIdx >= 0
      ? turns.slice(0, targetIdx + 1).map((t) => ({
          ...t,
          id: randomUUID(),
          threadId: newThreadId,
        }))
      : [];
    const savedTurns = store.saveTurns(newThreadId, copiedTurns);

    bus.broadcast('thread_updated', { thread: branchThread });
    return {
      thread: branchThread,
      turns: savedTurns,
    };
  }

  async function startReview(threadId, { instructions = '', baseBranch = '' } = {}) {
    const trimmedInstr = typeof instructions === 'string' ? instructions.trim() : '';
    const trimmedBranch = typeof baseBranch === 'string' ? baseBranch.trim() : '';
    const reviewTarget = trimmedInstr
      ? { type: 'custom', instructions: trimmedInstr }
      : trimmedBranch
        ? { type: 'baseBranch', branch: trimmedBranch }
        : { type: 'uncommittedChanges' };
    const displayPrompt = trimmedInstr
      ? `/review ${trimmedInstr}`
      : trimmedBranch
        ? `/review --base ${trimmedBranch}`
        : '/review';
    return startTurn(threadId, { prompt: displayPrompt, reviewTarget });
  }

  return {
    bootstrap,
    getCliSettings,
    setExperimentalFeature,
    getThreadGoal,
    setThreadGoal,
    clearThreadGoal,
    browseDirectory,
    pickDirectory,
    pickFiles,
    uploadFile,
    searchWorkspaceFiles,
    getSideChat,
    createSideChat,
    updateSideChat,
    deleteSideChat,
    startSideChatTurn,
    abortSideChatTurn,
    resetSideChat,
    getSubagentDetail,
    listSkills,
    listCommands,
    listPlugins,
    listMcpServers,
    compactThread,
    revertThread,
    forkThread,
    startReview,
    getProject: (id) => store.getProject(id) || null,
    addProject,
    removeProject,
    createThread,
    getThreadDetail,
    updateThread,
    deleteThread,
    startTurn,
    steerTurn,
    getThreadQueue,
    enqueueTurn,
    removeQueuedTurn,
    steerQueuedTurn,
    abortTurn,
    resolveApproval,
    getThreadDiff,
    mergeWorktree,
    cleanupWorktree,
    restartProvider,
    shutdown,
  };
}
