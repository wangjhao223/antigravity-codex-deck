((global) => {
  'use strict';

  const {
    api,
    ApiError,
    connectEventStream,
    escapeHtml,
    sanitizeHttpUrl,
    highlightCodeLines,
    renderMarkdown,
    renderDiffDrawerHtml,
    renderUnifiedDiffHtml,
    PERMISSION_MODES,
    canUseWorktree,
    createAppStore,
    createEmptyDiffState,
    createEmptyFilePreview,
    formatEffortLabel,
    getGoalStatusMeta,
    getActivePendingApprovals,
    getActiveProject,
    getActiveThread,
    getActiveTurns,
    getPendingCountForThread,
    getSideChatKey,
    getActiveSideChatGroup,
    getActiveSideChat,
    hasAnyRunningSideChat,
    computeCacheHitRate,
    formatCacheHitRate,
    getThreadTelemetry,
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
  } = global.CodexDeck;

const store = createAppStore();
const rootEl = document.getElementById('app');

let els = null;
let sseClient = null;
let toastTimer = null;
let chatRenderRaf = null;
let turnRailScrollRaf = null;
let turnFlashTimer = null;
let activeTurnRailId = '';
let autoScrollEnabled = true;
let isRestarting = false;
let restartConfirmOpen = false;
let appAbortController = new AbortController();
let layoutObserver = null;
let workspaceUnsub = null;

const QUICK_REFRESH_STORAGE_KEY = 'codex_deck_quick_refresh_restore';
const RESTORE_GLOBAL_KEY = '__CODEX_DECK_RESTORE_SNAPSHOT__';

let hostWorkspacePaths = [];
let builtinSlashCommands = [];
let codexSkills = [];
let customPrompts = [];
let slashCommandsMeta = { cwd: '', fetchedAt: 0, loading: false, sources: null };
let infoModal = null; // { title: string, items: Array<{ name, meta?, desc? }>, emptyText?: string } | null
let goalModal = null; // { objective, tokenBudget, hasExisting, threadId, saving, error } | null
const cliSettingsModal = {
  open: false,
  loading: false,
  search: '',
  filter: 'common', // 'common' | 'enabled' | 'all'
  busyFeatures: new Set(),
  error: '',
};
let revertTurnTarget = null; // { threadId, turnId, turnIndex, removedCount, prompt, attachments, mode: 'revert' | 'edit' } | null
let archiveModalOpen = false;
let selectedArchiveIds = new Set();
let slashMenu = {
  open: false,
  query: '',
  items: [],
  selectedIndex: 0,
};

const FALLBACK_BUILTIN_SLASH_COMMANDS = [
  { name: 'btw', usage: '/btw <问题>', desc: '在侧边聊天快速追问（继承当前上下文，不污染主对话）', group: '内置命令', acceptsArgs: true },
  { name: 'side', usage: '/side [问题]', desc: '打开右侧「侧边聊天」面板并可选发送问题', group: '内置命令', acceptsArgs: true },
  { name: 'attach', usage: '/attach', desc: '选择本地文件或图片导入到当前对话', group: '内置命令', acceptsArgs: false },
  { name: 'new', usage: '/new', desc: '新建一个空白对话', group: '内置命令', acceptsArgs: false },
  { name: 'undo', usage: '/undo [步数]', desc: '回退撤销最近 N 轮对话（默认 1 轮，不撤销本地文件修改）', group: '内置命令', acceptsArgs: true },
  { name: 'fork', usage: '/fork [分支标题]', desc: '从当前进度创建一条持久化分支对话', group: '内置命令', acceptsArgs: true },
  { name: 'compact', usage: '/compact', desc: '压缩当前对话上下文（Codex 原生）', group: '内置命令', acceptsArgs: false },
  { name: 'review', usage: '/review [说明]', desc: '对当前仓库发起 Codex 代码审查', group: '内置命令', acceptsArgs: true },
  { name: 'model', usage: '/model [模型]', desc: '切换模型（无参数打开菜单）', group: '内置命令', acceptsArgs: true },
  { name: 'effort', usage: '/effort [强度]', desc: '切换推理深度（low/medium/high/xhigh/max/ultra）', group: '内置命令', acceptsArgs: true },
  { name: 'goal', usage: '/goal [目标 | clear]', desc: '开启、编辑或清除当前对话的持续目标模式 (Goals)', group: '内置命令', acceptsArgs: true },
  { name: 'settings', usage: '/settings', desc: '查看 Codex CLI 动态配置与切换实验特性开关', group: '内置命令', acceptsArgs: false },
  { name: 'permissions', usage: '/permissions [模式]', desc: '切换权限模式（supervised/read-only/workspace-write/full-access）', group: '内置命令', acceptsArgs: true },
  { name: 'diff', usage: '/diff', desc: '打开右侧「改动 Diff」面板', group: '内置命令', acceptsArgs: false },
  { name: 'status', usage: '/status', desc: '展开左侧状态栏并刷新状态', group: '内置命令', acceptsArgs: false },
  { name: 'mcp', usage: '/mcp', desc: '查看 Codex 已加载的 MCP 服务状态', group: '内置命令', acceptsArgs: false },
  { name: 'skills', usage: '/skills', desc: '实时刷新并查看本机与插件的 Codex Skills', group: '内置命令', acceptsArgs: false },
  { name: 'plugins', usage: '/plugins', desc: '查看 Codex 已安装的插件状态', group: '内置命令', acceptsArgs: false },
  { name: 'resume', usage: '/resume', desc: '复制终端恢复命令 codex resume', group: '内置命令', acceptsArgs: false },
  { name: 'rename', usage: '/rename <新标题>', desc: '重命名当前对话', group: '内置命令', acceptsArgs: true },
  { name: 'abort', usage: '/abort', desc: '中止当前正在运行的回合', group: '内置命令', acceptsArgs: false },
  { name: 'help', usage: '/help', desc: '刷新并查看所有可用斜杠命令', group: '内置命令', acceptsArgs: false },
];

function expandCustomPromptBody(body, rawArgs) {
  const template = String(body || '');
  const trimmedArgs = String(rawArgs || '').trim();
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < trimmedArgs.length; i += 1) {
    const ch = trimmedArgs[i];
    if (quote) {
      if (ch === '\\' && i + 1 < trimmedArgs.length && trimmedArgs[i + 1] === quote) {
        cur += trimmedArgs[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) tokens.push(cur);

  const named = new Map();
  for (const tok of tokens) {
    const eqIdx = tok.indexOf('=');
    if (eqIdx > 0) {
      const k = tok.slice(0, eqIdx);
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
        named.set(k, tok.slice(eqIdx + 1));
      }
    }
  }

  let usedPlaceholder = false;
  const expanded = template.replace(/\$\$|\$ARGUMENTS|\$([1-9])|\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, posDigit, namedKey) => {
    if (full === '$$') return '$';
    if (full === '$ARGUMENTS') {
      usedPlaceholder = true;
      return trimmedArgs;
    }
    if (posDigit) {
      usedPlaceholder = true;
      return tokens[Number(posDigit) - 1] ?? '';
    }
    if (namedKey && named.has(namedKey)) {
      usedPlaceholder = true;
      return named.get(namedKey);
    }
    return full;
  });

  if (!usedPlaceholder && trimmedArgs) {
    return `${expanded}\n\n${trimmedArgs}`;
  }
  return expanded;
}

async function loadSlashCommands({ cwd = '', forceReload = false } = {}) {
  const state = store.getState();
  const targetCwd = cwd || getActiveThread(state)?.cwd || getActiveProject(state)?.rootPath || '';
  if (slashCommandsMeta.loading && !forceReload && slashCommandsMeta.cwd === targetCwd) {
    return;
  }
  slashCommandsMeta.loading = true;
  try {
    const res = await api.listCommands(targetCwd, forceReload);
    if (Array.isArray(res?.builtin) && res.builtin.length > 0) {
      builtinSlashCommands = res.builtin;
    }
    codexSkills = Array.isArray(res?.skills) ? res.skills : [];
    customPrompts = Array.isArray(res?.prompts) ? res.prompts : [];
    slashCommandsMeta.cwd = targetCwd;
    slashCommandsMeta.fetchedAt = Date.now();
    slashCommandsMeta.sources = res?.sources || null;
    if (slashMenu.open) {
      updateSlashMenuFromInput({ skipAutoRefresh: true });
    }
  } catch {
    // Fallback to legacy /api/skills if backend hasn't restarted yet
    try {
      const res = await api.listSkills(targetCwd, forceReload);
      codexSkills = Array.isArray(res?.skills) ? res.skills : [];
      slashCommandsMeta.cwd = targetCwd;
      slashCommandsMeta.fetchedAt = Date.now();
      if (slashMenu.open) {
        updateSlashMenuFromInput({ skipAutoRefresh: true });
      }
    } catch {
      // Non-fatal
    }
  } finally {
    slashCommandsMeta.loading = false;
  }
}

function maybeRefreshSlashCommands() {
  const state = store.getState();
  const targetCwd = getActiveThread(state)?.cwd || getActiveProject(state)?.rootPath || '';
  const stale = (Date.now() - slashCommandsMeta.fetchedAt) > 2500;
  const cwdChanged = targetCwd !== slashCommandsMeta.cwd;
  if (!slashCommandsMeta.loading && (stale || cwdChanged)) {
    void loadSlashCommands({ cwd: targetCwd, forceReload: true });
  }
}

function getAllSlashCandidates() {
  const builtins = builtinSlashCommands.length > 0 ? builtinSlashCommands : FALLBACK_BUILTIN_SLASH_COMMANDS;
  const promptItems = customPrompts.map((pr) => ({
    name: pr.name,
    shortName: pr.shortName,
    usage: pr.usage || `/${pr.name}`,
    desc: pr.desc || pr.path || '自定义 Prompt 命令',
    group: pr.group || '自定义命令 (Prompts)',
    isPrompt: true,
    promptRecord: pr,
    acceptsArgs: true,
  }));
  const skillItems = codexSkills.map((sk) => ({
    name: sk.name,
    usage: `/${sk.name} [指令]`,
    desc: sk.description || 'Codex Skill',
    group: sk.pluginId ? '插件 Skills' : 'Codex Skills',
    isSkill: true,
    skill: sk,
    acceptsArgs: true,
  }));
  return [...promptItems, ...skillItems, ...builtins];
}

function closeSlashMenu() {
  if (!slashMenu.open && !els?.slashMenu) return;
  slashMenu.open = false;
  slashMenu.query = '';
  slashMenu.items = [];
  slashMenu.selectedIndex = 0;
  if (els?.slashMenu) {
    els.slashMenu.classList.add('hidden');
    els.slashMenu.innerHTML = '';
  }
}

function renderSlashMenu() {
  if (!els?.slashMenu) return;
  if (!slashMenu.open || slashMenu.items.length === 0) {
    els.slashMenu.classList.add('hidden');
    els.slashMenu.innerHTML = '';
    return;
  }

  const groups = new Map();
  slashMenu.items.forEach((item, idx) => {
    const g = item.group || '命令';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push({ item, idx });
  });

  const sections = [];
  for (const [groupName, list] of groups.entries()) {
    sections.push(`<div class="slash-group-label">${escapeHtml(groupName)}</div>`);
    for (const { item, idx } of list) {
      const highlighted = idx === slashMenu.selectedIndex;
      sections.push(`
        <button
          type="button"
          role="option"
          aria-selected="${highlighted ? 'true' : 'false'}"
          class="slash-item ${highlighted ? 'is-highlighted' : ''}"
          data-action="pick-slash-item"
          data-slash-index="${idx}"
        >
          <span class="slash-item-name">${escapeHtml(item.usage || `/${item.name}`)}</span>
          <span class="slash-item-desc">${escapeHtml(item.desc || '')}</span>
        </button>
      `);
    }
  }

  els.slashMenu.innerHTML = sections.join('');
  els.slashMenu.classList.remove('hidden');
  const activeEl = els.slashMenu.querySelector('.slash-item.is-highlighted');
  activeEl?.scrollIntoView({ block: 'nearest' });
}

function updateSlashMenuFromInput({ skipAutoRefresh = false } = {}) {
  if (!els?.composerInput) return;
  const val = els.composerInput.value;
  // Open only when input is a single token starting with '/' (no whitespace or second slash)
  if (!val.startsWith('/') || /\s/.test(val) || val.indexOf('/', 1) !== -1) {
    closeSlashMenu();
    return;
  }
  if (!skipAutoRefresh) {
    maybeRefreshSlashCommands();
  }
  const q = val.slice(1).toLowerCase();
  const all = getAllSlashCandidates();
  const filtered = all.filter((item) => {
    if (!q) return true;
    return item.name.toLowerCase().includes(q)
      || (item.shortName || '').toLowerCase().includes(q)
      || (item.desc || '').toLowerCase().includes(q);
  }).slice(0, 30);

  if (filtered.length === 0) {
    closeSlashMenu();
    return;
  }
  slashMenu.open = true;
  slashMenu.query = q;
  slashMenu.items = filtered;
  if (slashMenu.selectedIndex >= filtered.length) {
    slashMenu.selectedIndex = 0;
  }
  renderSlashMenu();
}

function applySlashSelection(item, { executeImmediate = false } = {}) {
  if (!item) return;
  closeSlashMenu();
  if (executeImmediate && !item.acceptsArgs) {
    els.composerInput.value = '';
    autoResizeTextarea();
    void tryExecuteSlashCommand(`/${item.name}`);
    return;
  }
  if (executeImmediate && (item.name === 'model' || item.name === 'effort' || item.name === 'permissions' || item.name === 'review' || item.name === 'goal' || item.name === 'settings')) {
    els.composerInput.value = '';
    autoResizeTextarea();
    void tryExecuteSlashCommand(`/${item.name}`);
    return;
  }
  els.composerInput.value = `/${item.name} `;
  autoResizeTextarea();
  els.composerInput.focus();
}

async function ensureActiveThreadForCommand(state) {
  let thread = getActiveThread(state);
  if (thread) return thread;
  const project = getActiveProject(state);
  if (!project) {
    openAddProjectModal();
    showToast('请先添加本地项目目录', 'error');
    return null;
  }
  const worktreeEligible = canUseWorktree(project).allowed;
  const res = await api.createThread({
    projectId: project.id,
    model: state.draft.model || 'default',
    reasoningEffort: state.draft.reasoningEffort || '',
    serviceTier: state.draft.serviceTier || null,
    approvalsReviewer: state.draft.approvalsReviewer || null,
    permissionMode: state.draft.permissionMode || 'supervised',
    workspaceMode: worktreeEligible && state.draft.workspaceMode === 'worktree' ? 'worktree' : 'direct',
  });
  if (res?.thread) {
    store.upsertThread(res.thread);
    state.activeThreadId = res.thread.id;
    await loadThreadDetail(res.thread.id, { silent: true });
    store.notify(true);
    return res.thread;
  }
  return null;
}

async function tryExecuteSlashCommand(rawInput) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed.startsWith('/')) return false;
  // Do not hijack Unix absolute file paths like /home/wjh/foo or /tmp/bar
  const match = trimmed.match(/^\/([a-zA-Z0-9._:-]+)(?:\s+([\s\S]*))?$/);
  if (!match) return false;

  const cmd = match[1].toLowerCase();
  const args = (match[2] || '').trim();
  const state = store.getState();
  const thread = getActiveThread(state);

  const clearInput = () => {
    els.composerInput.value = '';
    autoResizeTextarea();
    closeSlashMenu();
  };

  switch (cmd) {
    case 'btw':
    case 'side':
      clearInput();
      openSideChatTab(args);
      return true;

    case 'attach':
      clearInput();
      void handlePickAttachments();
      return true;

    case 'new':
    case 'clear':
      clearInput();
      enterNewThreadDraft();
      showToast('已切换到新对话');
      return true;

    case 'abort':
    case 'stop':
      clearInput();
      await handleAbortActiveTurn();
      return true;

    case 'diff':
      clearInput();
      state.rightPanelUserToggled = true;
      state.rightPanelOpen = true;
      state.rightPanelTab = 'diff';
      store.notify(true);
      if (state.activeThreadId) {
        void refreshThreadDiff(state.activeThreadId);
      }
      return true;

    case 'status':
      clearInput();
      lastSig.globalStatusBar = '';
      renderGlobalStatusBar(state);
      void runBootstrap();
      showToast('已刷新底部状态栏');
      return true;

    case 'resume':
      clearInput();
      if (!thread?.providerThreadId) {
        showToast('当前对话尚未生成 Codex 会话 ID', 'error');
        return true;
      }
      await copyText(`codex resume ${thread.providerThreadId}`, '已复制终端恢复命令');
      return true;

    case 'rename':
      if (!thread) {
        showToast('请先进入一个对话后再重命名', 'error');
        return true;
      }
      clearInput();
      if (!args) {
        state.editingThreadId = thread.id;
        store.notify(true);
        return true;
      }
      await handleSaveInlineRename(thread.id, args);
      showToast(`已重命名为「${args}」`, 'success');
      return true;

    case 'model':
      clearInput();
      if (!args) {
        state.openDropdown = 'model';
        store.notify(true);
        return true;
      }
      if (args.toLowerCase() === 'default') {
        await handleControlChange({ model: 'default' });
        showToast('已切换为默认模型', 'success');
        return true;
      }
      {
        const target = state.models.find((m) => {
          const slug = (m.model || m.id || '').toLowerCase();
          const disp = (m.displayName || '').toLowerCase();
          return slug === args.toLowerCase() || slug.includes(args.toLowerCase()) || disp.includes(args.toLowerCase());
        });
        if (!target) {
          showToast(`未找到匹配模型: ${args}`, 'error');
          state.openDropdown = 'model';
          store.notify(true);
          return true;
        }
        await handleControlChange({ model: target.model || target.id });
        showToast(`已切换模型: ${target.displayName || target.model}`, 'success');
        return true;
      }

    case 'effort':
      clearInput();
      if (!args) {
        state.openDropdown = 'effort';
        store.notify(true);
        return true;
      }
      {
        const eff = args.toLowerCase() === 'default' ? '' : args.toLowerCase();
        await handleControlChange({ reasoningEffort: eff });
        showToast(`已切换推理深度: ${eff || '默认'}`, 'success');
        return true;
      }

    case 'permissions':
    case 'perm':
      clearInput();
      if (!args) {
        state.openDropdown = 'permission';
        store.notify(true);
        return true;
      }
      {
        const found = PERMISSION_MODES.find(
          (p) => p.value === args.toLowerCase() || p.label.includes(args) || (p.shortLabel || '').includes(args)
        );
        if (!found) {
          showToast(`无效权限模式: ${args}`, 'error');
          state.openDropdown = 'permission';
          store.notify(true);
          return true;
        }
        await handleControlChange({ permissionMode: found.value });
        showToast(`已切换权限模式: ${found.label}`, 'success');
        return true;
      }

    case 'compact':
      clearInput();
      if (!thread) {
        showToast('当前还没有可压缩的对话', 'error');
        return true;
      }
      try {
        await api.compactThread(thread.id);
        showToast('已发起上下文压缩（Codex 正在后台整理上下文）', 'success');
      } catch (err) {
        showToast(err?.message || '压缩上下文失败', 'error');
      }
      return true;

    case 'undo':
    case 'revert':
      clearInput();
      if (!thread) {
        showToast('当前还没有可回退的对话', 'error');
        return true;
      }
      {
        const steps = args ? Math.max(1, parseInt(args, 10) || 1) : 1;
        await executeRevertThread(thread.id, { steps, restoreToComposer: !els.composerInput.value.trim() });
      }
      return true;

    case 'fork':
      clearInput();
      if (!thread) {
        showToast('当前还没有可创建分支的对话', 'error');
        return true;
      }
      await executeForkThread(thread.id, { title: args });
      return true;

    case 'review':
      clearInput();
      try {
        const targetThread = await ensureActiveThreadForCommand(state);
        if (!targetThread) return true;
        autoScrollEnabled = true;
        const baseMatch = args.match(/^--base\s+(\S+)$/);
        const res = await api.startReview(targetThread.id, baseMatch
          ? { baseBranch: baseMatch[1] }
          : { instructions: args });
        if (res?.turn) {
          store.upsertTurn(targetThread.id, res.turn);
        }
        targetThread.status = 'running';
        store.notify(true);
        scrollToBottom(true);
        showToast('已启动 Codex 代码审查', 'success');
      } catch (err) {
        showToast(err?.message || '启动代码审查失败', 'error');
      }
      return true;

    case 'mcp':
      clearInput();
      try {
        const res = await api.listMcpServers(thread?.id || '');
        const servers = Array.isArray(res?.servers) ? res.servers : [];
        infoModal = {
          title: `Codex MCP 服务 (${servers.length})`,
          emptyText: '当前 Codex 配置下未检测到已加载的 MCP 服务。',
          items: servers.map((s) => ({
            name: s.name,
            meta: `${s.toolsCount || 0} 工具${s.resourcesCount ? ` · ${s.resourcesCount} 资源` : ''}`,
            desc: s.authStatus ? `认证状态: ${s.authStatus}` : '',
          })),
        };
        lastSig.modal = '';
        store.notify(true);
      } catch (err) {
        showToast(err?.message || '查询 MCP 状态失败', 'error');
      }
      return true;

    case 'skills':
      clearInput();
      await loadSlashCommands({ forceReload: true });
      infoModal = {
        title: `Codex Skills (${codexSkills.length})`,
        emptyText: '当前工作区与 ~/.codex 中未发现启用的 Skill。',
        items: codexSkills.map((sk) => ({
          name: `/${sk.name}`,
          meta: sk.pluginId ? `插件 ${sk.pluginId}` : (sk.scope || 'user'),
          desc: sk.description || sk.path,
        })),
      };
      lastSig.modal = '';
      store.notify(true);
      return true;

    case 'plugins':
      clearInput();
      try {
        const res = await api.listPlugins();
        const plugins = Array.isArray(res?.plugins) ? res.plugins : [];
        infoModal = {
          title: `Codex 已安装插件 (${plugins.length})`,
          emptyText: '当前 Codex 配置下未检测到已安装的插件。',
          items: plugins.map((p) => ({
            name: p.displayName || p.name,
            meta: `${p.enabled ? '已启用' : '未启用'}${p.version ? ` · v${p.version}` : ''}${p.marketplace ? ` · ${p.marketplace}` : ''}`,
            desc: p.description || p.id,
          })),
        };
        lastSig.modal = '';
        store.notify(true);
      } catch (err) {
        showToast(err?.message || '查询 Codex 插件失败', 'error');
      }
      return true;

    case 'goal':
      clearInput();
      if (args && /^(clear|清除|off|stop|delete|remove)$/i.test(args)) {
        await handleClearGoal();
        return true;
      }
      openGoalModal(args);
      return true;

    case 'settings':
      clearInput();
      openCliSettingsModal();
      return true;

    case 'help':
      clearInput();
      await loadSlashCommands({ forceReload: true });
      infoModal = {
        title: '可用斜杠命令（/）',
        items: getAllSlashCandidates().map((c) => ({
          name: c.usage || `/${c.name}`,
          meta: c.group,
          desc: c.desc,
        })),
      };
      lastSig.modal = '';
      store.notify(true);
      return true;

    default: {
      // 1. Check dynamically scanned custom prompt markdown files (~/.codex/prompts/*.md & <cwd>/.codex/prompts/*.md)
      const promptMatch = customPrompts.find(
        (pr) => pr.name.toLowerCase() === cmd || (pr.shortName && pr.shortName.toLowerCase() === cmd)
      );
      if (promptMatch) {
        clearInput();
        try {
          const targetThread = await ensureActiveThreadForCommand(state);
          if (!targetThread) return true;
          autoScrollEnabled = true;
          const expandedText = expandCustomPromptBody(promptMatch.body, args);
          const res = await api.startTurn(targetThread.id, expandedText);
          if (res?.turn) {
            store.upsertTurn(targetThread.id, res.turn);
          }
          targetThread.status = 'running';
          store.notify(true);
          scrollToBottom(true);
        } catch (err) {
          showToast(err?.message || `执行自定义命令 /${promptMatch.name} 失败`, 'error');
        }
        return true;
      }

      // 2. Check dynamically loaded Codex Skills (including plugin skills)
      const skill = codexSkills.find((sk) => sk.name.toLowerCase() === cmd);
      if (skill) {
        clearInput();
        try {
          const targetThread = await ensureActiveThreadForCommand(state);
          if (!targetThread) return true;
          autoScrollEnabled = true;
          const textPrompt = args || `请按 ${skill.name} skill 执行当前任务。`;
          const res = await api.startTurn(targetThread.id, textPrompt, [{ name: skill.name, path: skill.path }]);
          if (res?.turn) {
            store.upsertTurn(targetThread.id, res.turn);
          }
          targetThread.status = 'running';
          store.notify(true);
          scrollToBottom(true);
        } catch (err) {
          showToast(err?.message || `调用 Skill /${skill.name} 失败`, 'error');
        }
        return true;
      }
      return false;
    }
  }
}
let folderBrowser = {
  loading: false,
  picking: false,
  currentPath: '',
  parentPath: null,
  isGitRepo: false,
  shortcuts: [],
  directories: [],
  showHidden: false,
  error: '',
  version: 0,
};

function fileUriToLocalPath(uri) {
  if (typeof uri !== 'string') return '';
  const trimmed = uri.trim();
  if (!trimmed) return '';
  if (!trimmed.startsWith('file://')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    let p = decodeURIComponent(parsed.pathname || '');
    if (/^\/[A-Za-z]:\//.test(p)) {
      p = p.slice(1);
    }
    return p;
  } catch {
    return '';
  }
}

function updateHostWorkspaceUris(uris) {
  const next = [];
  const seen = new Set();
  for (const uri of Array.isArray(uris) ? uris : []) {
    const p = fileUriToLocalPath(uri);
    if (p && !seen.has(p)) {
      seen.add(p);
      next.push(p);
    }
  }
  hostWorkspacePaths = next;
  const state = store.getState();
  if (state.addProjectModalOpen || state.projects.length === 0) {
    lastSig.modal = '';
    store.notify(true);
  }
}

async function loadFolderBrowser(dirPath = '', showHidden = folderBrowser.showHidden) {
  const reqVersion = folderBrowser.version + 1;
  folderBrowser = {
    ...folderBrowser,
    loading: true,
    showHidden: Boolean(showHidden),
    error: '',
    version: reqVersion,
  };
  lastSig.modal = '';
  renderModalLayer(store.getState());

  try {
    const data = await api.browseDirectory(dirPath, Boolean(showHidden));
    if (folderBrowser.version !== reqVersion) return;
    folderBrowser = {
      ...folderBrowser,
      loading: false,
      currentPath: data.currentPath || '',
      parentPath: data.parentPath ?? null,
      isGitRepo: Boolean(data.isGitRepo),
      shortcuts: Array.isArray(data.shortcuts) ? data.shortcuts : [],
      directories: Array.isArray(data.directories) ? data.directories : [],
      error: '',
      version: reqVersion + 1,
    };
  } catch (err) {
    if (folderBrowser.version !== reqVersion) return;
    folderBrowser = {
      ...folderBrowser,
      loading: false,
      error: err?.message || '读取目录失败',
      version: reqVersion + 1,
    };
  }
  lastSig.modal = '';
  renderModalLayer(store.getState());
}

function openAddProjectModal(initialPath = '') {
  const state = store.getState();
  state.addProjectModalOpen = true;
  const startPath = initialPath
    || hostWorkspacePaths[0]
    || getActiveProject(state)?.rootPath
    || folderBrowser.currentPath
    || '';
  lastSig.modal = '';
  store.notify(true);
  void loadFolderBrowser(startPath, folderBrowser.showHidden);
}

async function handlePickNativeDirectory(target = 'modal') {
  if (folderBrowser.picking) return;
  const state = store.getState();
  const modalInput = els.modalLayer.querySelector('#modal-project-path');
  const onboardInput = els.chatContent.querySelector('#onboard-root-path');
  const initialPath = (target === 'onboard' ? onboardInput?.value : modalInput?.value)
    || folderBrowser.currentPath
    || hostWorkspacePaths[0]
    || getActiveProject(state)?.rootPath
    || '';

  folderBrowser = { ...folderBrowser, picking: true, error: '', version: folderBrowser.version + 1 };
  if (state.addProjectModalOpen) {
    lastSig.modal = '';
    renderModalLayer(state);
  }
  showToast('正在打开系统资源管理器，请选择项目文件夹...');

  try {
    const res = await api.pickDirectory(initialPath);
    folderBrowser = { ...folderBrowser, picking: false, version: folderBrowser.version + 1 };
    if (res?.cancelled) {
      if (state.addProjectModalOpen) {
        lastSig.modal = '';
        renderModalLayer(store.getState());
      }
      return;
    }
    if (!res?.path) {
      const msg = res?.error || '未选择目录，可直接使用内嵌目录浏览器';
      folderBrowser = { ...folderBrowser, error: msg, version: folderBrowser.version + 1 };
      showToast(msg, 'error');
      if (target === 'onboard') {
        openAddProjectModal(initialPath);
      } else {
        lastSig.modal = '';
        renderModalLayer(store.getState());
      }
      return;
    }

    if (target === 'onboard') {
      const inp = els.chatContent.querySelector('#onboard-root-path');
      if (inp) {
        inp.value = res.path;
        inp.focus();
      }
      showToast(`已选择目录: ${res.path}`, 'success');
    } else {
      await loadFolderBrowser(res.path, folderBrowser.showHidden);
      const inp = els.modalLayer.querySelector('#modal-project-path');
      if (inp) {
        inp.value = res.path;
        inp.focus();
      }
      showToast(`已选择目录: ${res.path}`, 'success');
    }
  } catch (err) {
    const msg = err?.message || '调起系统资源管理器失败';
    folderBrowser = { ...folderBrowser, picking: false, error: msg, version: folderBrowser.version + 1 };
    showToast(msg, 'error');
    if (state.addProjectModalOpen) {
      lastSig.modal = '';
      renderModalLayer(store.getState());
    }
  }
}

// Render signatures to prevent unnecessary DOM churn on unaffected panes
const lastSig = {
  sidebar: '',
  sidebarFooter: '',
  globalStatusBar: '',
  topbar: '',
  diagnostic: '',
  goalBanner: '',
  turnRail: '',
  approvals: '',
  composerContext: '',
  controls: '',
  actions: '',
  queueTray: '',
  diff: '',
  modal: '',
};

const renderedTurnsMeta = new Map(); // turnId -> signature
const userInputDrafts = new Map(); // approvalId -> { answers: Record<string, { selected: string, custom: string }>, form: Record<string, any> }
const LEFT_SIDEBAR_WIDTH_STORAGE_KEY = 'codex_deck_left_sidebar_width';
const LEFT_SIDEBAR_MIN_WIDTH = 200;
const LEFT_SIDEBAR_MAX_WIDTH = 520;
let leftSidebarCustomWidth = (() => {
  try {
    const raw = Number(window.localStorage?.getItem(LEFT_SIDEBAR_WIDTH_STORAGE_KEY));
    return Number.isFinite(raw) && raw >= LEFT_SIDEBAR_MIN_WIDTH ? Math.round(raw) : null;
  } catch {
    return null;
  }
})();

const RIGHT_PANEL_WIDTH_STORAGE_KEY = 'codex_deck_right_panel_width';
let rightPanelCustomWidth = (() => {
  try {
    const raw = Number(window.localStorage?.getItem(RIGHT_PANEL_WIDTH_STORAGE_KEY));
    return Number.isFinite(raw) && raw >= 260 ? Math.round(raw) : null;
  } catch {
    return null;
  }
})();

function getWorkspaceHorizontalChrome(state) {
  if (!state || state.layoutMode === 'narrow') return 0;
  // .app-workspace right padding (8px)
  // + left gutter (8px: #left-sidebar-resizer when expanded or main-pane margin-left when collapsed)
  // + #right-panel-resizer (8px) when right panel is open
  return 16 + (state.rightPanelOpen ? 8 : 0);
}

function clampRightPanelWidth(widthPx, state = store?.getState?.()) {
  const totalW = rootEl?.clientWidth || window.innerWidth || 1200;
  const chromeW = getWorkspaceHorizontalChrome(state);
  const minLeftW = (state && state.layoutMode !== 'narrow' && !state.sidebarCollapsed)
    ? LEFT_SIDEBAR_MIN_WIDTH
    : 0;
  const maxW = Math.max(
    320,
    Math.min(Math.floor(totalW * 0.72), totalW - chromeW - minLeftW - 320),
  );
  return Math.max(260, Math.min(maxW, Math.round(widthPx)));
}

const COLLAPSED_PROJECTS_STORAGE_KEY = 'codex_deck_collapsed_projects';
const collapsedProjectIds = (() => {
  try {
    const raw = window.localStorage?.getItem(COLLAPSED_PROJECTS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string' && id) : []);
  } catch {
    return new Set();
  }
})();

function saveCollapsedProjects() {
  try {
    window.localStorage?.setItem(
      COLLAPSED_PROJECTS_STORAGE_KEY,
      JSON.stringify(Array.from(collapsedProjectIds)),
    );
  } catch {
    // Ignore storage errors.
  }
}

let sidebarSearchQuery = '';

function getTargetRightPanelWidth(state) {
  if (!state?.rightPanelOpen || state?.layoutMode === 'narrow') return 0;
  if (rightPanelCustomWidth) {
    return clampRightPanelWidth(rightPanelCustomWidth, state);
  }
  const viewportW = rootEl?.clientWidth || window.innerWidth || 0;
  if (state.rightPanelTab === 'diff' && viewportW >= 1120) {
    return clampRightPanelWidth(580, state);
  }
  return 400;
}

function clampLeftSidebarWidth(widthPx, state = store?.getState?.()) {
  const totalW = rootEl?.clientWidth || window.innerWidth || 1200;
  const chromeW = getWorkspaceHorizontalChrome(state);
  const rightW = getTargetRightPanelWidth(state);
  const availableW = totalW - rightW - chromeW - 320;
  const maxW = Math.max(
    LEFT_SIDEBAR_MIN_WIDTH,
    Math.min(LEFT_SIDEBAR_MAX_WIDTH, Math.floor(totalW * 0.45), availableW),
  );
  return Math.max(LEFT_SIDEBAR_MIN_WIDTH, Math.min(maxW, Math.round(widthPx)));
}

function applyLeftSidebarWidth(state) {
  if (!els?.sidebar) return;
  if (state.layoutMode === 'narrow' || state.sidebarCollapsed || !leftSidebarCustomWidth) {
    els.sidebar.style.width = '';
    return;
  }
  const clamped = clampLeftSidebarWidth(leftSidebarCustomWidth, state);
  els.sidebar.style.width = `${clamped}px`;
}

function applyRightPanelWidth(state) {
  if (!els?.diffDrawer) return;
  if (state.layoutMode === 'narrow') {
    els.diffDrawer.style.width = '';
    return;
  }
  if (rightPanelCustomWidth) {
    els.diffDrawer.style.width = `${clampRightPanelWidth(rightPanelCustomWidth, state)}px`;
    return;
  }
  const viewportW = rootEl?.clientWidth || window.innerWidth || 0;
  if (state.rightPanelOpen && state.rightPanelTab === 'diff' && viewportW >= 1120) {
    els.diffDrawer.style.width = `${clampRightPanelWidth(580, state)}px`;
    return;
  }
  els.diffDrawer.style.width = '';
}

const sideChatDrafts = new Map(); // `${threadKey}:${sideChatId}` -> string
let lastSideChatTabsSig = '';
let lastSideChatControlsSig = '';
let lastSideChatTurnsSig = '';
let lastSideChatActiveId = '';
let prevRightPanelTab = 'side';
let subagentInspector = {
  open: false,
  agentThreadId: '',
  label: '',
  model: '',
  status: '',
  loading: false,
  error: null,
  data: null,
  pollTimer: null,
  version: 0,
};

function stopSubagentPoll() {
  if (subagentInspector.pollTimer) {
    clearInterval(subagentInspector.pollTimer);
    subagentInspector.pollTimer = null;
  }
}

function resetSubagentInspector() {
  stopSubagentPoll();
  if (!subagentInspector.open) return false;
  subagentInspector = {
    open: false,
    agentThreadId: '',
    label: '',
    model: '',
    status: '',
    loading: false,
    error: null,
    data: null,
    pollTimer: null,
    version: subagentInspector.version + 1,
  };
  lastSig.diff = '';
  lastSig.globalStatusBar = '';
  return true;
}

function closeSubagentInspector() {
  const state = store.getState();
  resetSubagentInspector();
  if (state.rightPanelTab === 'subagent') {
    state.rightPanelTab = prevRightPanelTab === 'diff' ? 'diff' : 'side';
  }
  store.notify(true);
  if (state.rightPanelOpen && state.rightPanelTab === 'diff' && state.activeThreadId) {
    void refreshThreadDiff(state.activeThreadId, { silent: true });
  } else if (state.rightPanelOpen && state.rightPanelTab === 'side') {
    void loadSideChat(state.activeThreadId);
  }
}

async function fetchSubagentDetail(agentThreadId, { silent = false } = {}) {
  if (!agentThreadId) return;
  if (!silent) {
    subagentInspector = {
      ...subagentInspector,
      loading: true,
      error: null,
      version: subagentInspector.version + 1,
    };
    lastSig.diff = '';
    store.notify(true);
  }
  try {
    const data = await api.getSubagentDetail(agentThreadId);
    if (!subagentInspector.open || subagentInspector.agentThreadId !== agentThreadId) return;
    subagentInspector = {
      ...subagentInspector,
      loading: false,
      error: null,
      data,
      version: subagentInspector.version + 1,
    };
    const isStillRunning = Array.isArray(data?.turns) && data.turns.some((t) => t.status === 'running');
    if (!isStillRunning && subagentInspector.status !== 'running') {
      stopSubagentPoll();
    }
    lastSig.diff = '';
    store.notify(true);
  } catch (err) {
    if (!subagentInspector.open || subagentInspector.agentThreadId !== agentThreadId) return;
    subagentInspector = {
      ...subagentInspector,
      loading: false,
      error: err?.message || '读取子代理详情失败',
      version: subagentInspector.version + 1,
    };
    lastSig.diff = '';
    store.notify(true);
  }
}

function openSubagentInspector({ agentThreadId, label = '', model = '', status = '' }) {
  stopSubagentPoll();
  if (!agentThreadId) {
    showToast('该子代理记录缺少会话 ID，无法展开详情', 'error');
    return;
  }
  const state = store.getState();
  if (state.rightPanelTab === 'diff' || state.rightPanelTab === 'side') {
    prevRightPanelTab = state.rightPanelTab;
  }
  state.rightPanelUserToggled = true;
  state.rightPanelOpen = true;
  state.rightPanelTab = 'subagent';
  subagentInspector = {
    open: true,
    agentThreadId,
    label: label || agentThreadId.slice(0, 12),
    model: model || '',
    status: status || '',
    loading: true,
    error: null,
    data: null,
    pollTimer: null,
    version: subagentInspector.version + 1,
  };
  lastSig.diff = '';
  lastSig.globalStatusBar = '';
  store.notify(true);
  void fetchSubagentDetail(agentThreadId);
  if (status === 'running') {
    subagentInspector.pollTimer = setInterval(() => {
      if (subagentInspector.open && subagentInspector.agentThreadId === agentThreadId) {
        void fetchSubagentDetail(agentThreadId, { silent: true });
      } else {
        stopSubagentPoll();
      }
    }, 2500);
  }
}
let mentionMenu = {
  open: false,
  query: '',
  startIdx: -1,
  items: [],
  selectedIndex: 0,
  searchTimer: null,
  reqId: 0,
};

function getSideChatDraftKey(threadKey, sideChatId) {
  return `${threadKey || '__draft__'}:${sideChatId || 'default'}`;
}

function getSideChatDraft(threadKey, sideChatId) {
  return sideChatDrafts.get(getSideChatDraftKey(threadKey, sideChatId)) || '';
}

function setSideChatDraft(threadKey, sideChatId, text) {
  const draftKey = getSideChatDraftKey(threadKey, sideChatId);
  if (text) {
    sideChatDrafts.set(draftKey, text);
  } else {
    sideChatDrafts.delete(draftKey);
  }
}

function saveCurrentSideChatInputDraft() {
  const inputEl = els?.diffDrawer?.querySelector('#side-chat-input');
  if (!(inputEl instanceof HTMLTextAreaElement)) return;
  const draftKey = inputEl.getAttribute('data-side-chat-draft-key');
  if (!draftKey) return;
  if (inputEl.value) {
    sideChatDrafts.set(draftKey, inputEl.value);
  } else {
    sideChatDrafts.delete(draftKey);
  }
}

function formatFileSize(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function getSafePreviewUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  if (s.startsWith('blob:') || /^data:image\/[a-zA-Z0-9.+-]+;base64,/i.test(s)) return s;
  if (/^\/api\//.test(s) && !s.startsWith('//')) return s;
  return '';
}

function revokeAttachmentPreview(att) {
  const url = att?.previewUrl;
  if (typeof url === 'string' && url.startsWith('blob:')) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }
}

function revokeAllAttachmentPreviews(list) {
  if (!Array.isArray(list)) return;
  for (const att of list) {
    revokeAttachmentPreview(att);
  }
}

function serializeAttachmentsForApi(list) {
  if (!Array.isArray(list)) return [];
  return list.map((att) => ({
    path: att.path,
    name: att.name,
    isImage: Boolean(att.isImage),
    size: Number(att.size || 0),
  }));
}

function addComposerAttachments(files = []) {
  if (!Array.isArray(files) || files.length === 0) return;
  const state = store.getState();
  const existing = new Set(state.composerAttachments.map((f) => f.path));
  let added = 0;
  for (const f of files) {
    if (!f || !f.path || existing.has(f.path)) {
      revokeAttachmentPreview(f);
      continue;
    }
    existing.add(f.path);
    const previewUrl = f.isImage ? getSafePreviewUrl(f.previewUrl) : '';
    state.composerAttachments = [
      ...state.composerAttachments,
      {
        path: f.path,
        name: f.name || f.path.split(/[\\/]/).pop() || 'file',
        isImage: Boolean(f.isImage),
        size: Number(f.size || 0),
        ...(previewUrl ? { previewUrl } : {}),
      },
    ];
    added += 1;
  }
  if (added > 0) {
    renderComposerAttachments(state);
    store.notify(true);
  }
}

function removeComposerAttachment(path) {
  const state = store.getState();
  const next = [];
  for (const f of state.composerAttachments) {
    if (f.path === path) {
      revokeAttachmentPreview(f);
    } else {
      next.push(f);
    }
  }
  state.composerAttachments = next;
  renderComposerAttachments(state);
  store.notify(true);
}

function renderComposerAttachments(state) {
  if (!els?.composerAttachments) return;
  const list = state.composerAttachments || [];
  if (list.length === 0) {
    els.composerAttachments.classList.add('hidden');
    els.composerAttachments.innerHTML = '';
    return;
  }
  els.composerAttachments.classList.remove('hidden');
  els.composerAttachments.innerHTML = list.map((att) => {
    const safePreview = att.isImage ? getSafePreviewUrl(att.previewUrl) : '';
    const mediaHtml = safePreview
      ? `<span class="att-thumb-wrap"><img class="att-thumb" src="${escapeHtml(safePreview)}" alt=""><span class="att-preview-popover" aria-hidden="true"><img src="${escapeHtml(safePreview)}" alt=""></span></span>`
      : `<span class="attachment-chip-icon">${att.isImage ? ICONS.image : ICONS.file}</span>`;
    return `
      <span class="attachment-chip ${att.isImage ? 'is-image' : ''}" title="${escapeHtml(att.path)}">
        ${mediaHtml}
        <span class="attachment-chip-name">${escapeHtml(att.name)}</span>
        ${att.size ? `<span class="attachment-chip-size">${escapeHtml(formatFileSize(att.size))}</span>` : ''}
        <button type="button" class="attachment-chip-remove" data-action="remove-attachment" data-path="${escapeHtml(att.path)}" title="移除附件" aria-label="移除附件">×</button>
      </span>
    `;
  }).join('');
}

async function handlePickAttachments() {
  const state = store.getState();
  const initialPath = getActiveThread(state)?.cwd || getActiveProject(state)?.rootPath || '';
  try {
    const res = await api.pickFiles(initialPath);
    if (res?.supported === false) {
      els.composerFileInput?.click();
      return;
    }
    if (res?.cancelled) return;
    if (Array.isArray(res?.files) && res.files.length > 0) {
      addComposerAttachments(res.files);
      showToast(`已导入 ${res.files.length} 个文件`, 'success');
    } else if (res?.error) {
      showToast(res.error, 'error');
      els.composerFileInput?.click();
    }
  } catch {
    els.composerFileInput?.click();
  }
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === 'string' ? reader.result : '';
      const idx = res.indexOf(',');
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(new Error(`读取文件失败: ${file.name}`));
    reader.readAsDataURL(file);
  });
}

async function handleBrowserFilesUpload(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;
  const uploaded = [];
  for (const file of files) {
    try {
      const base64 = await readFileAsBase64(file);
      const saved = await api.uploadFile({
        name: file.name || `pasted-${Date.now()}.png`,
        base64,
        mimeType: file.type || '',
      });
      if (saved?.path) {
        const isImg = Boolean(saved.isImage) || /^image\//i.test(file.type || '');
        let previewUrl = getSafePreviewUrl(saved.previewUrl);
        if (!previewUrl && isImg && typeof URL?.createObjectURL === 'function') {
          try {
            previewUrl = URL.createObjectURL(file);
          } catch {
            previewUrl = '';
          }
        }
        uploaded.push({
          ...saved,
          isImage: isImg,
          ...(previewUrl ? { previewUrl } : {}),
        });
      }
    } catch (err) {
      showToast(err?.message || `导入 ${file.name} 失败`, 'error');
    }
  }
  if (uploaded.length > 0) {
    addComposerAttachments(uploaded);
    showToast(`已导入 ${uploaded.length} 个文件`, 'success');
  }
}

function closeMentionMenu() {
  if (!mentionMenu.open && !els?.mentionMenu) return;
  if (mentionMenu.searchTimer) {
    clearTimeout(mentionMenu.searchTimer);
    mentionMenu.searchTimer = null;
  }
  mentionMenu.open = false;
  mentionMenu.query = '';
  mentionMenu.startIdx = -1;
  mentionMenu.items = [];
  mentionMenu.selectedIndex = 0;
  if (els?.mentionMenu) {
    els.mentionMenu.classList.add('hidden');
    els.mentionMenu.innerHTML = '';
  }
}

function renderMentionMenu() {
  if (!els?.mentionMenu) return;
  if (!mentionMenu.open || mentionMenu.items.length === 0) {
    els.mentionMenu.classList.add('hidden');
    els.mentionMenu.innerHTML = '';
    return;
  }
  els.mentionMenu.classList.remove('hidden');
  els.mentionMenu.innerHTML = `
    <div class="slash-group-label">工作区文件引用（@）</div>
    ${mentionMenu.items.map((item, idx) => `
      <button
        type="button"
        role="option"
        aria-selected="${idx === mentionMenu.selectedIndex ? 'true' : 'false'}"
        class="slash-item ${idx === mentionMenu.selectedIndex ? 'is-selected' : ''}"
        data-action="pick-mention-item"
        data-mention-index="${idx}"
      >
        <div class="slash-item-main">
          <span class="slash-item-name">${escapeHtml(item.name)}</span>
          <span class="slash-item-desc">${escapeHtml(item.relPath || item.path)}</span>
        </div>
      </button>
    `).join('')}
  `;
}

function applyMentionSelection(item) {
  if (!item || !els?.composerInput) return;
  const val = els.composerInput.value;
  const caret = els.composerInput.selectionStart ?? val.length;
  if (mentionMenu.startIdx >= 0 && mentionMenu.startIdx <= caret) {
    const before = val.slice(0, mentionMenu.startIdx);
    const after = val.slice(caret);
    els.composerInput.value = `${before}${after}`.replace(/^\s+/, '');
    autoResizeTextarea();
  }
  addComposerAttachments([item]);
  closeMentionMenu();
  els.composerInput.focus();
}

function updateMentionMenuFromInput() {
  if (!els?.composerInput) return;
  const val = els.composerInput.value;
  const caret = els.composerInput.selectionStart ?? val.length;
  const beforeCaret = val.slice(0, caret);
  const match = beforeCaret.match(/(^|\s)@([^\s@]*)$/);
  if (!match) {
    closeMentionMenu();
    return;
  }
  const query = match[2] || '';
  const startIdx = beforeCaret.length - query.length - 1;
  const state = store.getState();
  const root = getActiveThread(state)?.cwd || getActiveProject(state)?.rootPath || '';
  if (!root) {
    closeMentionMenu();
    return;
  }
  mentionMenu.query = query;
  mentionMenu.startIdx = startIdx;
  if (mentionMenu.searchTimer) clearTimeout(mentionMenu.searchTimer);
  const reqId = ++mentionMenu.reqId;
  mentionMenu.searchTimer = setTimeout(async () => {
    try {
      const res = await api.searchFiles(root, query);
      if (reqId !== mentionMenu.reqId) return;
      const items = Array.isArray(res?.files) ? res.files.slice(0, 12) : [];
      mentionMenu.items = items;
      mentionMenu.selectedIndex = 0;
      mentionMenu.open = items.length > 0;
      renderMentionMenu();
    } catch {
      if (reqId === mentionMenu.reqId) closeMentionMenu();
    }
  }, 110);
}

async function loadSideChat(threadId, sideChatId = '') {
  const key = threadId || '__draft__';
  try {
    const data = await api.getSideChat(key, sideChatId);
    if (data?.threadId) {
      store.applySideChat(data, { forceActive: false });
    }
  } catch {
    // Non-fatal
  }
}

function openSideChatTab(initialQuestion = '') {
  const state = store.getState();
  resetSubagentInspector();
  state.rightPanelUserToggled = true;
  state.rightPanelOpen = true;
  state.rightPanelTab = 'side';
  store.notify(true);
  void loadSideChat(state.activeThreadId);
  if (initialQuestion && initialQuestion.trim()) {
    void handleSendSideChat(initialQuestion.trim());
  } else {
    requestAnimationFrame(() => {
      els.diffDrawer?.querySelector('#side-chat-input')?.focus();
    });
  }
}

function handleSelectSideChat(sideChatId) {
  if (!sideChatId) return;
  saveCurrentSideChatInputDraft();
  const state = store.getState();
  if (state.openDropdown === 'sideModel' || state.openDropdown === 'sideEffort') {
    state.openDropdown = null;
  }
  const key = getSideChatKey(state);
  store.selectSideChat(key, sideChatId);
  requestAnimationFrame(() => {
    const inputEl = els.diffDrawer?.querySelector('#side-chat-input');
    if (inputEl instanceof HTMLTextAreaElement) {
      inputEl.focus();
    }
  });
}

async function handleCreateSideChat() {
  saveCurrentSideChatInputDraft();
  const state = store.getState();
  const key = getSideChatKey(state);
  if (state.openDropdown === 'sideModel' || state.openDropdown === 'sideEffort') {
    state.openDropdown = null;
  }
  try {
    const res = await api.createSideChatSession(key, {});
    if (res?.sideChat) {
      store.applySideChat(res.sideChat, {
        forceActive: true,
        preferredSideChatId: res.sideChatId || res.sideChat.activeSideChatId || null,
      });
    }
    requestAnimationFrame(() => {
      els.diffDrawer?.querySelector('#side-chat-input')?.focus();
    });
  } catch (err) {
    showToast(err?.message || '新建侧边聊天失败', 'error');
  }
}

async function handleDeleteSideChat(sideChatId) {
  if (!sideChatId || sideChatId === 'default') return;
  const state = store.getState();
  const key = getSideChatKey(state);
  const group = getActiveSideChatGroup(state);
  if (group.sessions.length <= 1) return;
  const isDeletingActive = group.activeSideChatId === sideChatId;
  if (isDeletingActive && (state.openDropdown === 'sideModel' || state.openDropdown === 'sideEffort')) {
    state.openDropdown = null;
  }
  sideChatDrafts.delete(getSideChatDraftKey(key, sideChatId));
  try {
    const updated = await api.deleteSideChatSession(key, sideChatId);
    if (updated?.threadId) {
      store.applySideChat(updated, { forceActive: isDeletingActive });
    }
  } catch (err) {
    showToast(err?.message || '关闭侧边聊天失败', 'error');
  }
}

async function handleUpdateSideChatConfig(patch = {}) {
  const state = store.getState();
  const key = getSideChatKey(state);
  const mainThread = getActiveThread(state);
  let session = getActiveSideChat(state);

  if (session.id === 'default') {
    try {
      const loaded = await api.getSideChat(key);
      if (loaded?.threadId) {
        store.applySideChat(loaded, { forceActive: true });
        session = getActiveSideChat(store.getState());
      }
    } catch {
      // fall through
    }
  }

  const nextPatch = {};
  if ('model' in patch) {
    const rawModel = typeof patch.model === 'string' ? patch.model.trim() : '';
    nextPatch.model = rawModel && rawModel !== 'inherit' ? rawModel : null;
    const nextEffectiveModel = nextPatch.model || mainThread?.model || state.draft.model || 'default';
    const supported = getReasoningEffortOptionsForModel(state, nextEffectiveModel)
      .map((opt) => opt.effort)
      .filter((eff) => eff !== 'persistent');
    if (session.reasoningEffort && !supported.includes(session.reasoningEffort)) {
      nextPatch.reasoningEffort = null;
    }
  }
  if ('reasoningEffort' in patch) {
    const rawEffort = typeof patch.reasoningEffort === 'string' ? patch.reasoningEffort.trim() : '';
    nextPatch.reasoningEffort = rawEffort && rawEffort !== 'inherit' && rawEffort !== 'persistent'
      ? rawEffort
      : null;
  }
  if (Object.keys(nextPatch).length === 0) {
    store.notify(true);
    return;
  }

  store.patchSideChatSession(key, session.id, nextPatch);
  if (session.id === 'default') return;

  try {
    const updated = await api.updateSideChatSession(key, session.id, nextPatch);
    if (updated?.threadId) {
      store.applySideChat(updated, { forceActive: false });
    }
  } catch (err) {
    showToast(err?.message || '更新侧边聊天配置失败', 'error');
    void loadSideChat(state.activeThreadId);
  }
}

async function handleSendSideChat(overrideText = '') {
  const state = store.getState();
  const key = getSideChatKey(state);
  const activeSideChat = getActiveSideChat(state);
  const targetSideChatId = activeSideChat.id;
  const inputEl = els.diffDrawer?.querySelector('#side-chat-input');
  const currentDraft = getSideChatDraft(key, targetSideChatId);
  const prompt = (overrideText || currentDraft || (inputEl instanceof HTMLTextAreaElement ? inputEl.value : '') || '').trim();
  if (!prompt) return;
  if (!state.codex?.available || state.codex?.needsLogin) {
    showToast('Codex CLI 尚未就绪', 'error');
    return;
  }
  const activeProject = getActiveProject(state);
  const activeThread = getActiveThread(state);

  setSideChatDraft(key, targetSideChatId, '');
  if (inputEl instanceof HTMLTextAreaElement && inputEl.getAttribute('data-side-chat-draft-key') === getSideChatDraftKey(key, targetSideChatId)) {
    inputEl.value = '';
  }

  const rawEffort = activeSideChat.reasoningEffort || activeThread?.reasoningEffort || state.draft.reasoningEffort || '';
  const effectiveEffort = rawEffort === 'persistent' ? 'medium' : rawEffort;

  try {
    const res = await api.startSideChatTurn(key, {
      ...(targetSideChatId && targetSideChatId !== 'default' ? { sideChatId: targetSideChatId } : {}),
      prompt,
      cwd: activeThread?.cwd || activeProject?.rootPath || '',
      model: activeSideChat.model || activeThread?.model || state.draft.model || 'default',
      reasoningEffort: effectiveEffort,
    });
    if (res?.sideChat) {
      const stillOnPlaceholder = targetSideChatId === 'default' && getActiveSideChat(store.getState()).id === 'default';
      store.applySideChat(res.sideChat, {
        forceActive: stillOnPlaceholder,
        preferredSideChatId: stillOnPlaceholder ? (res.sideChatId || null) : null,
      });
    }
  } catch (err) {
    setSideChatDraft(key, targetSideChatId, prompt);
    const liveInput = els.diffDrawer?.querySelector('#side-chat-input');
    if (liveInput instanceof HTMLTextAreaElement && liveInput.getAttribute('data-side-chat-draft-key') === getSideChatDraftKey(key, targetSideChatId)) {
      liveInput.value = prompt;
    }
    showToast(err?.message || '侧边聊天发送失败', 'error');
  }
}

async function handleAbortSideChat() {
  const state = store.getState();
  const key = getSideChatKey(state);
  const activeSideChat = getActiveSideChat(state);
  try {
    await api.abortSideChatTurn(key, activeSideChat.id !== 'default' ? activeSideChat.id : '');
    showToast('已请求中止侧边聊天');
  } catch (err) {
    showToast(err?.message || '中止侧边聊天失败', 'error');
  }
}

async function handleResetSideChat() {
  const state = store.getState();
  const key = getSideChatKey(state);
  const activeSideChat = getActiveSideChat(state);
  try {
    const fresh = await api.resetSideChat(key, activeSideChat.id !== 'default' ? activeSideChat.id : '');
    if (fresh?.threadId) {
      store.applySideChat(fresh, { forceActive: false });
    }
    showToast('已重置当前侧边聊天（保留模型与推理配置）');
  } catch (err) {
    showToast(err?.message || '重置侧边聊天失败', 'error');
  }
}

function getActivePendingUserInput(state) {
  const pending = getActivePendingApprovals(state);
  return pending.find((a) => a.kind === 'user_input') || null;
}

function getOrCreateInputDraft(approvalId) {
  let draft = userInputDrafts.get(approvalId);
  if (!draft) {
    draft = { answers: {}, form: {} };
    userInputDrafts.set(approvalId, draft);
  }
  return draft;
}

function formatSingleLineSummary(text, maxLen = 180) {
  const collapsed = String(text || '').replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

function safeExternalUrl(url) {
  const raw = String(url || '').trim();
  if (/^https?:\/\//i.test(raw)) return raw;
  return '';
}

const ICONS = {
  brand: '<svg class="ui-icon ui-icon-brand" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="4"/><path d="M8 9.5l3 2.5-3 2.5"/><path d="M13 14.5h3.5"/></svg>',
  menu: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4.25h11M2.5 8h11M2.5 11.75h11"/></svg>',
  plus: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.25v9.5M3.25 8h9.5"/></svg>',
  folder: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.25 4.5a1.25 1.25 0 0 1 1.25-1.25h2.6l1.3 1.5h5.1a1.25 1.25 0 0 1 1.25 1.25v5.5a1.25 1.25 0 0 1-1.25 1.25h-9A1.25 1.25 0 0 1 2.25 11.5z"/></svg>',
  close: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.25 4.25l7.5 7.5M11.75 4.25l-7.5 7.5"/></svg>',
  edit: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M10.9 2.9l2.2 2.2-7.3 7.3-2.8.6.6-2.8z"/></svg>',
  archive: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.25" y="2.75" width="11.5" height="2.75" rx="0.75"/><path d="M3.25 5.5v6.5a1.25 1.25 0 0 0 1.25 1.25h7a1.25 1.25 0 0 0 1.25-1.25V5.5M6.5 8.25h3"/></svg>',
  unarchive: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5L2.5 8.5l2 2"/><path d="M2.75 8.5h6.5a3 3 0 1 1 0 6H7.5"/></svg>',
  refresh: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.35-3.42"/><path d="M13 2.75v2.75h-2.75"/></svg>',
  send: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 12.75V3.5"/><path d="M4.25 7.25L8 3.5l3.75 3.75"/></svg>',
  stop: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><rect class="ui-fill" x="4.5" y="4.5" width="7" height="7" rx="1.2"/></svg>',
  spark: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.25l1.35 3.65L13 7.25l-3.65 1.35L8 12.25l-1.35-3.65L3 7.25l3.65-1.35z"/></svg>',
  diff: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.25 3.5v4.5M3 5.75h4.5M3 11.75h4.5M10.75 4.25v7.5M8.75 6.25l2-2 2 2"/></svg>',
  terminal: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5l3.25 3L3 10.5M7.5 11.5h5.25"/></svg>',
  copy: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5"/><path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"/></svg>',
  search: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.25"/><path d="M10.2 10.2l3.05 3.05"/></svg>',
  chevron: '<svg class="ui-icon ui-icon-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>',
  chevronDown: '<svg class="ui-icon ui-icon-caret" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.25L8 9.75l3.5-3.5"/></svg>',
  check: '<svg class="ui-icon ui-icon-check" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5"/></svg>',
  panelLeft: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M6 2.5v11"/></svg>',
  panelRight: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M10 2.5v11"/></svg>',
  branch: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="5" cy="3.75" r="1.5"/><circle cx="5" cy="12.25" r="1.5"/><circle cx="11" cy="6.25" r="1.5"/><path d="M5 5.25v5.5M11 7.75c0 2-1.5 2.75-6 2.75"/></svg>',
  agents: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="4" r="2"/><circle cx="3.75" cy="11.5" r="1.75"/><circle cx="12.25" cy="11.5" r="1.75"/><path d="M6.8 5.6L4.7 9.9M9.2 5.6l2.1 4.3M5.5 11.5h5"/></svg>',
  paperclip: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M11.7 5.2L6.8 10.1a2 2 0 1 1-2.8-2.8l5.6-5.6a3.2 3.2 0 1 1 4.5 4.5l-5.8 5.8a4.4 4.4 0 0 1-6.2-6.2l5-5"/></svg>',
  file: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.25h5l3 3v8.5A1.25 1.25 0 0 1 10.75 15h-6.5A1.25 1.25 0 0 1 3 13.75v-10.25A1.25 1.25 0 0 1 4.25 2.25z"/><path d="M9 2.25v3h3"/></svg>',
  image: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.25" y="3" width="11.5" height="10" rx="1.5"/><circle cx="5.75" cy="6.5" r="1"/><path d="M2.5 11l3.2-3 2.3 2 2.2-2.2 3.3 3.2"/></svg>',
  sideChat: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3.75A1.5 1.5 0 0 1 4 2.25h8a1.5 1.5 0 0 1 1.5 1.5v5.5a1.5 1.5 0 0 1-1.5 1.5H7.25L4 13.5v-2.75H4a1.5 1.5 0 0 1-1.5-1.5z"/></svg>',
  target: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><circle cx="8" cy="8" r="2.5"/><circle class="ui-fill" cx="8" cy="8" r="0.8"/></svg>',
  settings: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2.1"/><path d="M8 2.1v1.5M8 12.4v1.5M2.1 8h1.5M12.4 8h1.5M3.8 3.8l1.1 1.1M11.1 11.1l1.1 1.1M12.2 3.8l-1.1 1.1M4.9 11.1l-1.1 1.1"/></svg>',
  pause: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.75 4v8M10.25 4v8"/></svg>',
  play: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path class="ui-fill" d="M5.5 3.75L12 8l-6.5 4.25z"/></svg>',
  more: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><circle class="ui-fill" cx="3.5" cy="8" r="1.2"/><circle class="ui-fill" cx="8" cy="8" r="1.2"/><circle class="ui-fill" cx="12.5" cy="8" r="1.2"/></svg>',
  bolt: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M9.1 1.75L3.6 8.65h4.05L6.9 14.25l5.5-6.9H8.35z"/></svg>',
  bell: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2a3.5 3.5 0 0 0-3.5 3.5v2.2c0 .6-.2 1.18-.58 1.65L3 10.5h10l-.92-1.15a2.65 2.65 0 0 1-.58-1.65V5.5A3.5 3.5 0 0 0 8 2z"/><path d="M6.5 12.25a1.5 1.5 0 0 0 3 0"/></svg>',
  bellOff: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 2.5l11 11"/><path d="M6.2 3.1A3.5 3.5 0 0 1 11.5 5.5v2.2c0 .38.08.75.24 1.09"/><path d="M4.5 5.8v1.9c0 .6-.2 1.18-.58 1.65L3 10.5h6.7"/><path d="M6.5 12.25a1.5 1.5 0 0 0 3 0"/></svg>',
};

function mountShell() {
  rootEl.innerHTML = `
    <div id="sidebar-backdrop" class="drawer-backdrop hidden"></div>
    <div class="app-workspace">
      <aside id="sidebar-panel" class="sidebar" aria-label="项目与对话列表">
        <div id="sidebar-main" class="sidebar-main"></div>
        <div id="sidebar-footer" class="sidebar-footer-bar"></div>
      </aside>
      <div id="left-sidebar-resizer" class="left-sidebar-resizer" role="separator" aria-orientation="vertical" aria-label="拖拽调节左侧栏宽度" title="拖拽调节左侧栏宽度（双击恢复默认）"></div>
      <main class="main-pane floating-island">
        <header id="topbar" class="topbar"></header>
        <div id="diagnostic-banner" class="diagnostic-banner hidden"></div>
        <div id="goal-banner" class="goal-banner hidden"></div>
        <div id="chat-stage" class="chat-stage">
          <div class="chat-body-wrap">
            <div id="chat-scroll" class="chat-scroll">
              <div id="chat-content" class="chat-content"></div>
            </div>
            <nav id="turn-rail" class="turn-rail hidden" aria-label="回合导航"></nav>
          </div>
          <button id="scroll-bottom-btn" type="button" class="btn scroll-bottom-btn hidden">↓ 回到底部</button>
          <div id="sticky-approval-dock" class="sticky-approval-dock hidden"></div>
          <section id="composer-panel" class="composer-panel">
            <div class="composer-card" id="composer-card">
              <div id="slash-menu" class="slash-menu hidden" role="listbox" aria-label="斜杠命令"></div>
              <div id="mention-menu" class="slash-menu hidden" role="listbox" aria-label="工作区文件引用"></div>
              <div id="composer-context-strip" class="composer-context-strip"></div>
              <div id="composer-queue-tray" class="composer-queue-tray hidden"></div>
              <div id="composer-attachments" class="composer-attachments hidden"></div>
              <input id="composer-file-input" type="file" multiple class="hidden">
              <div class="composer-input-wrap">
                <textarea id="composer-input" class="composer-textarea" rows="1" placeholder="向 Codex 发送指令，输入 / 用命令，@ 引用文件，或粘贴/拖入文件..."></textarea>
              </div>
              <div class="composer-footer">
                <div id="composer-controls" class="composer-controls"></div>
                <div id="composer-actions" class="composer-actions"></div>
              </div>
            </div>
          </section>
        </div>
      </main>
      <div id="right-panel-resizer" class="right-panel-resizer hidden" role="separator" aria-orientation="vertical" aria-label="拖拽调节右侧栏宽度" title="拖拽调节右侧栏宽度（双击恢复默认）"></div>
      <aside id="diff-drawer" class="diff-drawer floating-island hidden" aria-label="侧边聊天与文件改动"></aside>
    </div>
    <footer id="global-status-bar" class="global-status-bar" aria-label="全局运行状态栏"></footer>
    <div id="modal-layer" class="modal-layer hidden"></div>
    <div id="toast-layer" class="toast-layer hidden"></div>
  `;

  els = {
    sidebarBackdrop: document.getElementById('sidebar-backdrop'),
    sidebar: document.getElementById('sidebar-panel'),
    sidebarMain: document.getElementById('sidebar-main'),
    sidebarFooter: document.getElementById('sidebar-footer'),
    leftResizer: document.getElementById('left-sidebar-resizer'),
    topbar: document.getElementById('topbar'),
    diagnostic: document.getElementById('diagnostic-banner'),
    goalBanner: document.getElementById('goal-banner'),
    chatStage: document.getElementById('chat-stage'),
    chatScroll: document.getElementById('chat-scroll'),
    chatContent: document.getElementById('chat-content'),
    turnRail: document.getElementById('turn-rail'),
    scrollBottomBtn: document.getElementById('scroll-bottom-btn'),
    approvalDock: document.getElementById('sticky-approval-dock'),
    composerCard: document.getElementById('composer-card'),
    slashMenu: document.getElementById('slash-menu'),
    mentionMenu: document.getElementById('mention-menu'),
    composerContextStrip: document.getElementById('composer-context-strip'),
    composerQueueTray: document.getElementById('composer-queue-tray'),
    composerAttachments: document.getElementById('composer-attachments'),
    composerFileInput: document.getElementById('composer-file-input'),
    composerControls: document.getElementById('composer-controls'),
    composerInput: document.getElementById('composer-input'),
    composerActions: document.getElementById('composer-actions'),
    rightResizer: document.getElementById('right-panel-resizer'),
    diffDrawer: document.getElementById('diff-drawer'),
    globalStatusBar: document.getElementById('global-status-bar'),
    modalLayer: document.getElementById('modal-layer'),
    toastLayer: document.getElementById('toast-layer'),
  };

  bindGlobalEvents();
  setupLayoutObserver();
}

function setupLayoutObserver() {
  const applyWidth = (width) => {
    const state = store.getState();
    const nextMode = width < 720 ? 'narrow' : 'wide';
    rootEl.dataset.layout = nextMode;
    let changed = false;
    if (state.layoutMode !== nextMode) {
      state.layoutMode = nextMode;
      if (nextMode === 'wide') {
        state.sidebarOpen = false;
      }
      changed = true;
    }
    if (changed) {
      store.notify();
    }
    applyRightPanelWidth(state);
    applyLeftSidebarWidth(state);
  };

  applyWidth(rootEl.clientWidth || window.innerWidth);
  if (layoutObserver) {
    layoutObserver.disconnect();
    layoutObserver = null;
  }
  if (typeof ResizeObserver !== 'undefined') {
    layoutObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        applyWidth(entry.contentRect.width);
      }
    });
    layoutObserver.observe(rootEl);
  } else {
    window.addEventListener('resize', () => applyWidth(window.innerWidth), {
      signal: appAbortController.signal,
    });
  }
}

let notifyAudioCtx = null;

function playCompletionChime(isError = false) {
  if (!store.getState().notifySound) return;
  try {
    const AudioCtx = global.AudioContext || global.webkitAudioContext;
    if (!AudioCtx) return;
    if (!notifyAudioCtx || notifyAudioCtx.state === 'closed') {
      notifyAudioCtx = new AudioCtx();
    }
    if (notifyAudioCtx.state === 'suspended') {
      notifyAudioCtx.resume().catch(() => {});
    }
    const ctx = notifyAudioCtx;
    const now = ctx.currentTime;
    const notes = isError ? [329.63, 261.63] : [523.25, 659.25];
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.13);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.13);
      gain.gain.exponentialRampToValueAtTime(0.075, now + idx * 0.13 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.13 + 0.24);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.13);
      osc.stop(now + idx * 0.13 + 0.26);
    });
  } catch {
    // ignore Web Audio failures in restricted webviews
  }
}

function handleTurnCompletionNotification(payload, prevTurn, prevThreadStatus) {
  if (!payload?.threadId) return;
  const newStatus = payload.status;
  if (newStatus !== 'completed' && newStatus !== 'failed') return;
  const wasActiveTurn = prevTurn
    ? (prevTurn.status === 'running' || prevTurn.status === 'waiting_approval')
    : (prevThreadStatus === 'running' || prevThreadStatus === 'waiting_approval');
  if (!wasActiveTurn) return;

  const state = store.getState();
  const thread = state.threads.find((t) => t.id === payload.threadId);
  const title = thread?.title || '对话任务';
  const startedAt = Number(payload.startedAt || prevTurn?.startedAt || 0);
  const finishedAt = Number(payload.finishedAt || Date.now());
  const elapsedMs = startedAt > 0 && finishedAt >= startedAt ? (finishedAt - startedAt) : 0;
  const isBackground = payload.threadId !== state.activeThreadId;
  const isLong = elapsedMs >= 15000;
  const isHidden = typeof document !== 'undefined' && document.hidden;
  const isError = newStatus === 'failed';

  if (isBackground) {
    store.markThreadUnreadDone(payload.threadId, newStatus);
    showToast(
      `${isError ? '后台任务失败' : '后台任务已完成'}：${title}`,
      isError ? 'error' : 'success',
      { jumpThreadId: payload.threadId },
    );
    playCompletionChime(isError);
  } else if (isLong || isHidden) {
    playCompletionChime(isError);
  }

  if (isHidden) {
    try {
      document.title = `${isError ? '✕ 任务失败' : '✓ 任务完成'} · ${title}`;
    } catch {}
    try {
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        new Notification(isError ? 'Codex Deck · 任务失败' : 'Codex Deck · 任务完成', {
          body: title,
          tag: `codex-deck-turn-${payload.threadId}`,
        });
      }
    } catch {
      // ignore desktop notification errors
    }
  }
}

function showToast(message, type = 'info', options = null) {
  const state = store.getState();
  const jumpThreadId = options && typeof options.jumpThreadId === 'string' ? options.jumpThreadId : '';
  state.toast = { message, type, jumpThreadId };
  renderToast(state);
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    state.toast = null;
    renderToast(store.getState());
  }, jumpThreadId ? 4500 : 2400);
}

async function copyText(text, successMsg = '已复制到剪贴板') {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      throw new Error('no clipboard api');
    }
    showToast(successMsg, 'success');
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      showToast(successMsg, 'success');
    } catch {
      showToast('复制失败，请手动复制', 'error');
    }
  }
}

function flashCopyFeedback(btn) {
  if (!(btn instanceof Element)) return;
  if (btn._copyTimer) {
    clearTimeout(btn._copyTimer);
    btn._copyTimer = null;
  }
  if (!Object.prototype.hasOwnProperty.call(btn.dataset, 'copyOrigHtml')) {
    btn.dataset.copyOrigHtml = btn.innerHTML;
  }
  const origHtml = btn.dataset.copyOrigHtml;
  btn.classList.add('is-copied');

  const iconEl = btn.querySelector('svg.ui-icon');
  const labelSpan = btn.querySelector('span');
  if (iconEl) {
    iconEl.outerHTML = ICONS.check;
    if (labelSpan && labelSpan.textContent?.trim()) {
      labelSpan.textContent = '已复制';
    }
  } else if (btn.hasAttribute('data-copy-code')) {
    btn.textContent = '已复制';
  } else {
    btn.innerHTML = `${ICONS.check}<span>已复制</span>`;
  }

  btn._copyTimer = setTimeout(() => {
    btn.classList.remove('is-copied');
    if (Object.prototype.hasOwnProperty.call(btn.dataset, 'copyOrigHtml')) {
      btn.innerHTML = origHtml;
      delete btn.dataset.copyOrigHtml;
    }
    btn._copyTimer = null;
  }, 1400);
}

async function handleOpenExternalLink(rawHref) {
  const safeHref = sanitizeHttpUrl(rawHref);
  if (!safeHref) return;

  if (typeof global.sidecar?.openLink === 'function') {
    try {
      const res = await global.sidecar.openLink(safeHref);
      if (!res?.isError) return;
    } catch {
      // Host may not advertise openLinks (-32601) or may reject; fall back to sidecar OS opener.
    }
  }

  if (typeof api?.openExternalUrl === 'function') {
    try {
      const res = await api.openExternalUrl(safeHref);
      if (res?.ok !== false) return;
    } catch {
      // Fall back to window.open / clipboard.
    }
  }

  if (!global.sidecar?.isMcpApp && typeof global.open === 'function') {
    try {
      const w = global.open(safeHref, '_blank', 'noopener,noreferrer');
      if (w) return;
    } catch {
      // Fall back to clipboard.
    }
  }

  await copyText(safeHref, '无法直接唤起浏览器，已复制链接');
}

function autoResizeTextarea() {
  const ta = els.composerInput;
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(168, Math.max(36, ta.scrollHeight))}px`;
}

function isNearBottom(container) {
  return container.scrollHeight - container.scrollTop - container.clientHeight <= 96;
}

function scrollToBottom(force = false) {
  if (!force && !autoScrollEnabled) return;
  els.chatScroll.scrollTop = els.chatScroll.scrollHeight;
  els.scrollBottomBtn.classList.add('hidden');
}

function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatFullDateTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${mo}-${da} ${hh}:${mm}`;
}

function formatRelativeTime(ts) {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay}天前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

async function executeRevertThread(threadId, { turnId = null, steps = 1, restoreToComposer = false } = {}) {
  try {
    const res = await api.revertThread(threadId, { turnId, steps });
    store.replaceThreadTurns(threadId, res?.thread, res?.turns || []);
    renderedTurnsMeta.clear();
    if (restoreToComposer && res?.revertedTurn) {
      const restoredPrompt = res.revertedTurn.prompt || '';
      const restoredAttachments = Array.isArray(res.revertedTurn.attachments) ? res.revertedTurn.attachments : [];
      if (els?.composerInput) {
        els.composerInput.value = restoredPrompt;
        autoResizeTextarea();
        els.composerInput.focus();
      }
      if (restoredAttachments.length > 0) {
        const state = store.getState();
        state.composerAttachments = restoredAttachments.map((a) => ({ ...a }));
        renderComposerAttachments(state);
      }
    }
    store.notify(true);
    showToast(`已回退 ${res?.removedCount || 1} 轮对话（本地文件改动不受影响）`, 'success');
    return true;
  } catch (err) {
    showToast(err?.message || '回退对话失败', 'error');
    return false;
  }
}

async function executeForkThread(threadId, { turnId = null, title = '' } = {}) {
  try {
    const res = await api.forkThread(threadId, { turnId, title });
    if (res?.thread) {
      store.replaceThreadTurns(res.thread.id, res.thread, res.turns || []);
      const state = store.getState();
      state.activeThreadId = res.thread.id;
      state.activeProjectId = res.thread.projectId;
      closeSubagentInspector();
      renderedTurnsMeta.clear();
      store.notify(true);
      scrollToBottom(true);
      showToast(`已创建持久化分支「${res.thread.title || '新分支'}」`, 'success');
      return true;
    }
    return false;
  } catch (err) {
    showToast(err?.message || '创建分支失败', 'error');
    return false;
  }
}

function formatCount(n) {
  const num = Number(n || 0);
  if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
  return String(num);
}

function formatDetailJson(detail) {
  if (detail === undefined || detail === null) return '';
  if (typeof detail === 'string') return detail;
  try {
    return JSON.stringify(detail, null, 2);
  } catch {
    return String(detail);
  }
}

function getQuickFillExamplePath(state) {
  const codexHome = state.codex?.codexHome;
  if (typeof codexHome === 'string' && codexHome.includes('/')) {
    const base = codexHome.replace(/\/\.codex\/?$/, '');
    if (base) return base;
  }
  return '/home/user/my-project';
}

// =========================================================================
// Data Loading & Actions
// =========================================================================

function saveRestartSnapshot(state, toastMessage = 'Codex Deck 已重启并加载最新版本') {
  const snapshot = {
    activeProjectId: state.activeProjectId || null,
    activeThreadId: state.activeThreadId || null,
    rightPanelOpen: Boolean(state.rightPanelOpen),
    rightPanelUserToggled: Boolean(state.rightPanelUserToggled),
    rightPanelTab: state.rightPanelTab === 'diff' ? 'diff' : 'side',
    sidebarCollapsed: Boolean(state.sidebarCollapsed),
    toastMessage,
    ts: Date.now(),
  };
  try {
    global[RESTORE_GLOBAL_KEY] = snapshot;
  } catch {
    // ignore
  }
  try {
    if (global.sessionStorage) {
      global.sessionStorage.setItem(QUICK_REFRESH_STORAGE_KEY, JSON.stringify(snapshot));
    }
  } catch {
    // Ignore storage quota/sandbox errors (e.g., opaque-origin MCP iframe).
  }
}

function clearRestartSnapshot() {
  try {
    delete global[RESTORE_GLOBAL_KEY];
  } catch {
    global[RESTORE_GLOBAL_KEY] = null;
  }
  try {
    global.sessionStorage?.removeItem(QUICK_REFRESH_STORAGE_KEY);
  } catch {
    // ignore
  }
}

function consumeRestartSnapshot() {
  try {
    const inMemory = global[RESTORE_GLOBAL_KEY];
    if (inMemory && typeof inMemory === 'object') {
      clearRestartSnapshot();
      if (typeof inMemory.ts !== 'number' || Date.now() - inMemory.ts <= 5 * 60 * 1000) {
        return inMemory;
      }
    }
  } catch {
    // ignore
  }
  try {
    if (!global.sessionStorage) return null;
    const raw = global.sessionStorage.getItem(QUICK_REFRESH_STORAGE_KEY);
    if (!raw) return null;
    global.sessionStorage.removeItem(QUICK_REFRESH_STORAGE_KEY);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.ts === 'number' && Date.now() - parsed.ts > 5 * 60 * 1000) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function buildCacheBustedReloadUrl(href = global.location?.href) {
  const url = new URL(href);
  url.searchParams.set('_r', String(Date.now()));
  return url.toString();
}

function teardownApp() {
  if (sseClient) {
    try { sseClient.close(); } catch {}
    sseClient = null;
  }
  if (toastTimer !== null) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (subagentInspector?.pollTimer !== null && subagentInspector?.pollTimer !== undefined) {
    clearInterval(subagentInspector.pollTimer);
    subagentInspector.pollTimer = null;
  }
  if (mentionMenu?.searchTimer !== null && mentionMenu?.searchTimer !== undefined) {
    clearTimeout(mentionMenu.searchTimer);
    mentionMenu.searchTimer = null;
  }
  if (chatRenderRaf !== null) {
    cancelAnimationFrame(chatRenderRaf);
    chatRenderRaf = null;
  }
  if (turnRailScrollRaf !== null) {
    cancelAnimationFrame(turnRailScrollRaf);
    turnRailScrollRaf = null;
  }
  if (turnFlashTimer !== null) {
    clearTimeout(turnFlashTimer);
    turnFlashTimer = null;
  }
  if (layoutObserver) {
    try { layoutObserver.disconnect(); } catch {}
    layoutObserver = null;
  }
  if (typeof workspaceUnsub === 'function') {
    try { workspaceUnsub(); } catch {}
    workspaceUnsub = null;
  }
  try {
    appAbortController.abort();
  } catch {
    // ignore
  }
}

async function waitForBackendHealth({ oldPid = null, restartMode = 'process-restart', startedBefore = Date.now(), timeoutMs = 15000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    try {
      const health = await api.getHealth();
      if (!health?.ok) continue;
      if (restartMode !== 'process-restart' || !oldPid) {
        return health;
      }
      if (typeof health.pid === 'number' && health.pid !== oldPid) {
        return health;
      }
      if (typeof health.startedAt === 'number' && health.startedAt >= startedBefore - 100) {
        return health;
      }
    } catch {
      // Backend is restarting; keep polling.
    }
  }
  throw new Error('等待 Codex Deck 后台重启超时');
}

function hasActiveRunningThreads(state) {
  return Array.isArray(state?.threads)
    && state.threads.some((t) => t.status === 'running' || t.status === 'waiting_approval');
}

function requestPluginRestart() {
  if (isRestarting) return;
  const state = store.getState();
  if (hasActiveRunningThreads(state)) {
    restartConfirmOpen = true;
    store.notify(true);
    return;
  }
  void executePluginRestart();
}

async function executePluginRestart() {
  if (isRestarting) return;
  restartConfirmOpen = false;
  isRestarting = true;
  const state = store.getState();
  lastSig.topbar = '';
  lastSig.sidebarFooter = '';
  lastSig.globalStatusBar = '';
  lastSig.modal = '';
  renderTopbar(state);
  renderSidebarFooter(state);
  renderGlobalStatusBar(state);
  renderModalLayer(state);

  const isMcpApp = Boolean(global.sidecar?.isMcpApp);
  const toastDoneMsg = 'Codex Deck 已重启并加载最新版本';
  saveRestartSnapshot(state, toastDoneMsg);

  if (isMcpApp) {
    showToast('正在重启 Codex Deck 服务并重载界面...', 'info');
    try {
      await api.restartSystem();
      const bundle = await api.getMcpUiBundle();
      if (!bundle || typeof bundle.css !== 'string' || !Array.isArray(bundle.scripts)) {
        throw new Error('获取最新界面资源失败');
      }

      teardownApp();

      let styleEl = document.getElementById('cd-app-style');
      if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = 'cd-app-style';
        document.head.appendChild(styleEl);
      }
      styleEl.textContent = bundle.css;

      const appEl = document.getElementById('app');
      if (appEl) {
        appEl.innerHTML = '<div id="boot-splash" class="boot-splash">正在重新加载 Codex Deck...</div>';
      }

      const oldScripts = Array.from(document.querySelectorAll('script[data-module]'));
      for (const node of oldScripts) {
        node.remove();
      }

      for (const item of bundle.scripts) {
        if (!item || typeof item.code !== 'string') continue;
        const script = document.createElement('script');
        if (item.file) {
          script.setAttribute('data-module', String(item.file));
        }
        script.textContent = item.code;
        document.body.appendChild(script);
      }
      return;
    } catch (err) {
      isRestarting = false;
      clearRestartSnapshot();
      lastSig.topbar = '';
      lastSig.sidebarFooter = '';
      lastSig.globalStatusBar = '';
      renderTopbar(store.getState());
      renderSidebarFooter(store.getState());
      renderGlobalStatusBar(store.getState());
      showToast(`重启失败：${err?.message || String(err)}`, 'error');
      return;
    }
  }

  // Sidecar HTTP mode
  showToast('正在重启 Codex Deck 服务...', 'info');
  try {
    const startedBefore = Date.now();
    const res = await api.restartSystem();
    const oldPid = typeof res?.pid === 'number' ? res.pid : null;
    const restartMode = res?.mode || 'process-restart';
    await waitForBackendHealth({ oldPid, restartMode, startedBefore, timeoutMs: 15000 });
    global.location.replace(buildCacheBustedReloadUrl(global.location.href));
  } catch (err) {
    isRestarting = false;
    clearRestartSnapshot();
    lastSig.topbar = '';
    lastSig.sidebarFooter = '';
    lastSig.globalStatusBar = '';
    renderTopbar(store.getState());
    renderSidebarFooter(store.getState());
    renderGlobalStatusBar(store.getState());
    showToast(`重启失败：${err?.message || String(err)}`, 'error');
  }
}

async function runBootstrap({ forceReloadCommands = false } = {}) {
  const state = store.getState();
  try {
    const data = await api.bootstrap();
    store.applyBootstrap(data);
    if (!sseClient) {
      startSseStream();
    }
    void loadSlashCommands({ forceReload: forceReloadCommands });
    if (state.activeThreadId) {
      await loadThreadDetail(state.activeThreadId, { silent: true });
      const activeThread = state.threads.find((t) => t.id === state.activeThreadId);
      const activeProj = state.projects.find((p) => p.id === activeThread?.projectId);
      if (
        state.diffDrawerOpen
        || (state.rightPanelOpen && state.rightPanelTab === 'diff')
        || activeProj?.isGitRepo
        || activeThread?.workspaceMode === 'worktree'
      ) {
        await refreshThreadDiff(state.activeThreadId, { silent: true });
      }
    }
    return true;
  } catch (err) {
    state.loading = false;
    if (err instanceof ApiError && err.status === 401) {
      state.authError = 'Sidecar Token 鉴权失败（HTTP 401），请通过 Antigravity 侧栏重新打开或在 URL 中附带有效 ?token= 参数。';
      if (sseClient) {
        sseClient.close();
        sseClient = null;
      }
    } else {
      showToast(err?.message || '初始化失败', 'error');
    }
    store.notify();
    return false;
  }
}

async function syncThreadGoal(threadId) {
  if (!threadId) return;
  try {
    const res = await api.getThreadGoal(threadId);
    if (res && Object.prototype.hasOwnProperty.call(res, 'goal')) {
      store.setThreadGoal(threadId, res.goal || null);
    }
  } catch {
    // Non-fatal background sync
  }
}

async function loadThreadDetail(threadId, { silent = false } = {}) {
  if (!threadId) return;
  try {
    const detail = await api.getThread(threadId);
    store.applyThreadDetail(detail);
    const state = store.getState();
    if (detail?.thread?.providerThreadId && state.codex?.mode === 'app-server') {
      void syncThreadGoal(threadId);
    }
  } catch (err) {
    if (!silent) {
      showToast(err?.message || '加载对话失败', 'error');
    }
  }
}

function openGoalModal(initialObjective = '') {
  const state = store.getState();
  const thread = getActiveThread(state);
  const existing = thread?.goal || null;
  goalModal = {
    objective: initialObjective || existing?.objective || '',
    tokenBudget: existing && typeof existing.tokenBudget === 'number' ? String(existing.tokenBudget) : '',
    hasExisting: Boolean(existing),
    threadId: thread?.id || null,
    saving: false,
    error: '',
  };
  lastSig.modal = '';
  store.notify(true);
  requestAnimationFrame(() => {
    const input = els.modalLayer?.querySelector('#goal-objective-input');
    input?.focus();
  });
}

async function handleSaveGoal() {
  if (!goalModal || goalModal.saving) return;
  const state = store.getState();
  const objInput = els.modalLayer?.querySelector('#goal-objective-input');
  const budgetInput = els.modalLayer?.querySelector('#goal-budget-input');
  const objective = String(objInput ? objInput.value : goalModal.objective).trim();
  const budgetRaw = String(budgetInput ? budgetInput.value : goalModal.tokenBudget).trim();
  goalModal.objective = objective;
  goalModal.tokenBudget = budgetRaw;

  if (!objective) {
    goalModal.error = '请输入持续目标内容';
    lastSig.modal = '';
    store.notify(true);
    return;
  }

  let tokenBudget = null;
  if (budgetRaw !== '') {
    const num = Number(budgetRaw);
    if (!Number.isFinite(num) || num < 0) {
      goalModal.error = 'Token 预算需为非负数字（或留空表示不限）';
      lastSig.modal = '';
      store.notify(true);
      return;
    }
    tokenBudget = Math.round(num);
  }

  goalModal.saving = true;
  goalModal.error = '';
  lastSig.modal = '';
  store.notify(true);

  try {
    let targetThread = getActiveThread(state);
    if (!targetThread) {
      targetThread = await ensureActiveThreadForCommand(state);
      if (!targetThread) {
        if (goalModal) {
          goalModal.saving = false;
          lastSig.modal = '';
          store.notify(true);
        }
        return;
      }
    }
    const res = await api.setThreadGoal(targetThread.id, {
      objective,
      tokenBudget,
      ...(goalModal.hasExisting ? {} : { status: 'active' }),
    });
    store.setThreadGoal(targetThread.id, res?.goal || null);
    goalModal = null;
    lastSig.modal = '';
    lastSig.goalBanner = '';
    lastSig.topbar = '';
    store.notify(true);
    showToast('持续目标已保存', 'success');
  } catch (err) {
    if (goalModal) {
      goalModal.saving = false;
      goalModal.error = err?.message || '保存持续目标失败';
      lastSig.modal = '';
      store.notify(true);
    }
    showToast(err?.message || '保存持续目标失败', 'error');
  }
}

async function handleToggleGoalPause() {
  const state = store.getState();
  const thread = getActiveThread(state);
  const goal = thread?.goal;
  if (!thread || !goal) return;
  const nextStatus = goal.status === 'active' ? 'paused' : 'active';
  try {
    const res = await api.setThreadGoal(thread.id, { status: nextStatus });
    store.setThreadGoal(thread.id, res?.goal || null);
    showToast(nextStatus === 'paused' ? '已暂停持续目标' : '已恢复持续目标', 'success');
  } catch (err) {
    showToast(err?.message || '切换持续目标状态失败', 'error');
  }
}

async function handleClearGoal() {
  const state = store.getState();
  const thread = getActiveThread(state);
  if (!thread || !thread.goal) {
    goalModal = null;
    lastSig.modal = '';
    store.notify(true);
    return;
  }
  try {
    await api.clearThreadGoal(thread.id);
    store.setThreadGoal(thread.id, null);
    goalModal = null;
    lastSig.modal = '';
    lastSig.goalBanner = '';
    lastSig.topbar = '';
    store.notify(true);
    showToast('已清除持续目标');
  } catch (err) {
    showToast(err?.message || '清除持续目标失败', 'error');
  }
}

async function refreshCliSettings({ silent = false } = {}) {
  cliSettingsModal.loading = true;
  cliSettingsModal.error = '';
  lastSig.modal = '';
  store.notify(true);
  try {
    const res = await api.getCliSettings();
    store.applyCliSettings(res);
    cliSettingsModal.loading = false;
    lastSig.modal = '';
    store.notify(true);
  } catch (err) {
    cliSettingsModal.loading = false;
    cliSettingsModal.error = err?.message || '读取 Codex CLI 设置失败';
    lastSig.modal = '';
    store.notify(true);
    if (!silent) showToast(cliSettingsModal.error, 'error');
  }
}

function openCliSettingsModal() {
  cliSettingsModal.open = true;
  cliSettingsModal.error = '';
  lastSig.modal = '';
  store.notify(true);
  void refreshCliSettings({ silent: true });
}

async function handleToggleCliFeature(name, currentEnabled) {
  if (!name || cliSettingsModal.busyFeatures.has(name)) return;
  const nextEnabled = !currentEnabled;
  cliSettingsModal.busyFeatures.add(name);
  cliSettingsModal.error = '';
  lastSig.modal = '';
  store.notify(true);
  try {
    const res = await api.setExperimentalFeature(name, nextEnabled);
    if (res?.cliSettings) {
      store.applyCliSettings(res.cliSettings);
    }
    if (res?.applied === false) {
      showToast(`${name} 当前被 Codex CLI 锁定或阶段受限，未能切换`, 'warning');
    } else {
      showToast(`${name} 已${(res?.actualEnabled ?? nextEnabled) ? '开启' : '关闭'}`, 'success');
    }
  } catch (err) {
    cliSettingsModal.error = err?.message || `切换 ${name} 失败`;
    showToast(cliSettingsModal.error, 'error');
  } finally {
    cliSettingsModal.busyFeatures.delete(name);
    lastSig.modal = '';
    store.notify(true);
  }
}

async function selectThread(threadId) {
  const state = store.getState();
  state.activeThreadId = threadId;
  if (threadId) {
    store.clearThreadUnreadDone(threadId);
  }
  const thread = state.threads.find((t) => t.id === threadId);
  if (thread) {
    state.activeProjectId = thread.projectId;
  }
  if (state.layoutMode === 'narrow') {
    state.sidebarOpen = false;
  }
  state.diff = createEmptyDiffState(state.diff);
  autoScrollEnabled = true;
  store.notify(true);

  if (threadId) {
    await loadThreadDetail(threadId);
    const project = state.projects.find((p) => p.id === thread?.projectId);
    if (state.diffDrawerOpen || project?.isGitRepo || thread?.workspaceMode === 'worktree') {
      await refreshThreadDiff(threadId, { silent: true });
    }
    if (state.rightPanelOpen && state.rightPanelTab === 'side') {
      void loadSideChat(threadId);
    }
    scrollToBottom(true);
  }
}

function enterNewThreadDraft(projectId = null) {
  const state = store.getState();
  if (projectId) {
    state.activeProjectId = projectId;
  }
  state.activeThreadId = null;
  state.diff = createEmptyDiffState(state.diff);
  if (state.layoutMode === 'narrow') {
    state.sidebarOpen = false;
  }
  const project = getActiveProject(state);
  if (!canUseWorktree(project).allowed) {
    state.draft.workspaceMode = 'direct';
  }
  store.notify(true);
  els.composerInput.focus();
}

async function refreshThreadDiff(threadId = store.getState().activeThreadId, { silent = false } = {}) {
  if (!threadId) return;
  const state = store.getState();
  state.diff.threadId = threadId;
  state.diff.loading = true;
  state.diff.error = null;
  store.notify();

  try {
    const data = await api.getThreadDiff(threadId);
    if (store.getState().activeThreadId === threadId) {
      state.diff.data = data;
      state.diff.loading = false;
      store.notify();
    }
  } catch (err) {
    if (store.getState().activeThreadId === threadId) {
      state.diff.loading = false;
      state.diff.error = err?.message || '获取 Diff 失败';
      store.notify();
    }
    if (!silent) showToast(err?.message || '获取 Diff 失败', 'error');
  }
}

async function handleSendComposer(options = {}) {
  const state = store.getState();
  const hasOverride = typeof options?.overridePrompt === 'string';
  const fromQuickReply = Boolean(options?.fromQuickReply);
  const prompt = hasOverride ? options.overridePrompt.trim() : els.composerInput.value.trim();
  const attachments = hasOverride ? [] : [...(state.composerAttachments || [])];
  if (!prompt && attachments.length === 0) return false;

  if (!hasOverride && prompt.startsWith('/') && attachments.length === 0) {
    const handled = await tryExecuteSlashCommand(prompt);
    if (handled) return true;
  }

  if (!state.codex?.available || state.codex?.needsLogin) {
    showToast('Codex CLI 尚未就绪，请先检查顶部诊断信息', 'error');
    return false;
  }

  const activeThread = getActiveThread(state);

  // Pending user_input question on active thread => directly submit typed answer!
  const pendingQuestion = activeThread ? getActivePendingUserInput(state) : null;
  if (pendingQuestion) {
    const questions = Array.isArray(pendingQuestion.detail?.questions) ? pendingQuestion.detail.questions : [];
    const answersPayload = {};
    if (questions.length === 1) {
      answersPayload[questions[0].id] = [prompt];
    } else if (questions.length > 1) {
      const draft = getOrCreateInputDraft(pendingQuestion.approvalId);
      let firstUnansweredId = null;
      for (const q of questions) {
        const entry = draft.answers[q.id];
        const val = (entry?.custom || '').trim() || (entry?.selected || '').trim();
        if (val) {
          answersPayload[q.id] = [val];
        } else if (!firstUnansweredId) {
          firstUnansweredId = q.id;
        }
      }
      if (firstUnansweredId) {
        answersPayload[firstUnansweredId] = [prompt];
      } else {
        answersPayload[questions[questions.length - 1].id] = [prompt];
      }
    } else {
      answersPayload.answer = [prompt];
    }
    if (!hasOverride) {
      els.composerInput.value = '';
      autoResizeTextarea();
    }
    const ok = await handleApprovalDecision(pendingQuestion.approvalId, 'allow', { answers: answersPayload });
    if (!ok && !hasOverride) {
      els.composerInput.value = prompt;
      autoResizeTextarea();
    }
    return Boolean(ok);
  }

  // Active running thread => Steer
  if (activeThread && (activeThread.status === 'running' || activeThread.status === 'waiting_approval')) {
    if (!state.codex?.supportsSteer) {
      showToast('当前兼容模式不支持运行中纠偏', 'error');
      return false;
    }
    try {
      if (!hasOverride) {
        els.composerInput.value = '';
        autoResizeTextarea();
      }
      await api.steerTurn(activeThread.id, prompt);
      showToast(fromQuickReply ? '已发送快捷回复' : '已发送纠偏指令', 'success');
      return true;
    } catch (err) {
      if (!hasOverride) {
        els.composerInput.value = prompt;
        autoResizeTextarea();
      }
      showToast(err?.message || (fromQuickReply ? '快捷回复发送失败' : '纠偏发送失败'), 'error');
      return false;
    }
  }

  // Existing idle/error thread => New turn
  if (activeThread) {
    try {
      if (!hasOverride) {
        els.composerInput.value = '';
        state.composerAttachments = [];
        renderComposerAttachments(state);
        autoResizeTextarea();
      }
      autoScrollEnabled = true;
      const turnOpts = {};
      if (activeThread.serviceTier) turnOpts.serviceTier = activeThread.serviceTier;
      if (activeThread.approvalsReviewer) turnOpts.approvalsReviewer = activeThread.approvalsReviewer;
      const res = await api.startTurn(activeThread.id, prompt, [], serializeAttachmentsForApi(attachments), turnOpts);
      if (!hasOverride) {
        revokeAllAttachmentPreviews(attachments);
      }
      if (res?.turn) {
        store.upsertTurn(activeThread.id, res.turn);
      }
      activeThread.status = 'running';
      store.notify(true);
      scrollToBottom(true);
      return true;
    } catch (err) {
      if (!hasOverride) {
        els.composerInput.value = prompt;
        state.composerAttachments = attachments;
        renderComposerAttachments(state);
        autoResizeTextarea();
      }
      showToast(err?.message || '发送失败', 'error');
      return false;
    }
  }

  // Draft mode => Auto-create thread on active project and start turn
  const activeProject = getActiveProject(state);
  if (!activeProject) {
    openAddProjectModal();
    showToast('请先添加本地项目目录', 'error');
    return false;
  }

  const worktreeEligible = canUseWorktree(activeProject).allowed;
  const payload = {
    projectId: activeProject.id,
    model: state.draft.model || 'default',
    reasoningEffort: state.draft.reasoningEffort || '',
    serviceTier: state.draft.serviceTier || null,
    approvalsReviewer: state.draft.approvalsReviewer || null,
    permissionMode: state.draft.permissionMode || 'supervised',
    workspaceMode: worktreeEligible && state.draft.workspaceMode === 'worktree' ? 'worktree' : 'direct',
    initialPrompt: prompt,
    ...(attachments.length > 0 ? { attachments: serializeAttachmentsForApi(attachments) } : {}),
  };

  try {
    if (!hasOverride) {
      els.composerInput.value = '';
      state.composerAttachments = [];
      renderComposerAttachments(state);
      autoResizeTextarea();
    }
    autoScrollEnabled = true;
    const res = await api.createThread(payload);
    if (!hasOverride) {
      revokeAllAttachmentPreviews(attachments);
    }
    if (res?.thread) {
      store.upsertThread(res.thread);
      state.activeThreadId = res.thread.id;
      await loadThreadDetail(res.thread.id, { silent: true });
      store.notify(true);
      scrollToBottom(true);
    }
    return true;
  } catch (err) {
    if (!hasOverride) {
      els.composerInput.value = prompt;
      state.composerAttachments = attachments;
      renderComposerAttachments(state);
      autoResizeTextarea();
    }
    showToast(err?.message || '创建对话失败', 'error');
    return false;
  }
}

async function handleQueueComposer() {
  const state = store.getState();
  const activeThread = getActiveThread(state);
  const prompt = els.composerInput.value.trim();
  const attachments = [...(state.composerAttachments || [])];
  if (!prompt && attachments.length === 0) return false;
  if (!activeThread) {
    return handleSendComposer();
  }
  if (!state.codex?.available || state.codex?.needsLogin) {
    showToast('Codex CLI 尚未就绪，请先检查顶部诊断信息', 'error');
    return false;
  }

  const payload = {
    prompt,
    ...(attachments.length > 0 ? { attachments: serializeAttachmentsForApi(attachments) } : {}),
    ...(activeThread.model ? { model: activeThread.model } : {}),
    ...(activeThread.reasoningEffort ? { reasoningEffort: activeThread.reasoningEffort } : {}),
    ...(activeThread.serviceTier ? { serviceTier: activeThread.serviceTier } : {}),
    ...(activeThread.approvalsReviewer ? { approvalsReviewer: activeThread.approvalsReviewer } : {}),
  };

  try {
    els.composerInput.value = '';
    state.composerAttachments = [];
    renderComposerAttachments(state);
    autoResizeTextarea();
    const res = await api.enqueueTurn(activeThread.id, payload);
    revokeAllAttachmentPreviews(attachments);
    if (Array.isArray(res?.queue)) {
      store.setThreadQueue(activeThread.id, res.queue);
    }
    showToast(res?.startedImmediately ? '已立即开始执行' : '已排入下一轮队列', 'success');
    return true;
  } catch (err) {
    els.composerInput.value = prompt;
    state.composerAttachments = attachments;
    renderComposerAttachments(state);
    autoResizeTextarea();
    showToast(err?.message || '排队失败', 'error');
    return false;
  }
}

async function handleRemoveQueuedTurn(itemId) {
  const state = store.getState();
  const thread = getActiveThread(state);
  if (!thread || !itemId) return;
  try {
    const res = await api.removeQueuedTurn(thread.id, itemId);
    if (Array.isArray(res?.queue)) {
      store.setThreadQueue(thread.id, res.queue);
    }
    showToast('已从队列移除', 'success');
  } catch (err) {
    showToast(err?.message || '移除队项失败', 'error');
  }
}

async function handleSteerQueuedTurn(itemId) {
  const state = store.getState();
  const thread = getActiveThread(state);
  if (!thread || !itemId) return;
  try {
    const res = await api.steerQueuedTurn(thread.id, itemId);
    if (Array.isArray(res?.queue)) {
      store.setThreadQueue(thread.id, res.queue);
    }
    showToast(res?.started ? '已立即启动执行' : '已插话发送该指令', 'success');
  } catch (err) {
    showToast(err?.message || '插话发送失败', 'error');
  }
}

async function handleEditQueuedTurn(itemId) {
  const state = store.getState();
  const thread = getActiveThread(state);
  if (!thread || !itemId) return;
  const queue = Array.isArray(state.queues?.[thread.id]) ? state.queues[thread.id] : [];
  const item = queue.find((q) => q && q.id === itemId);
  if (!item) return;
  try {
    const res = await api.removeQueuedTurn(thread.id, itemId);
    if (Array.isArray(res?.queue)) {
      store.setThreadQueue(thread.id, res.queue);
    }
    const curVal = els.composerInput.value.trim();
    const nextPrompt = String(item.prompt || '').trim();
    els.composerInput.value = curVal && nextPrompt ? `${curVal}\n${nextPrompt}` : (nextPrompt || curVal);
    els.composerInput.disabled = false;
    autoResizeTextarea();
    els.composerInput.focus();
  } catch (err) {
    showToast(err?.message || '取回编辑失败', 'error');
  }
}

function scrollPreviewTargetLineIntoView() {
  if (!els?.diffDrawer) return;
  requestAnimationFrame(() => {
    const targetRow = els.diffDrawer.querySelector('.fp-row.is-highlighted');
    if (targetRow && typeof targetRow.scrollIntoView === 'function') {
      targetRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  });
}

async function openFileSource(rawPath, { preferBuiltIn = false } = {}) {
  const cleanPath = String(rawPath || '').trim();
  if (!cleanPath) return;
  const state = store.getState();
  const thread = getActiveThread(state);
  const project = getActiveProject(state);
  const cwd = thread?.cwd || project?.rootPath || '';
  const threadId = thread?.id || '';
  const canHostOpen = !preferBuiltIn && typeof global.sidecar?.openFile === 'function';

  if (!canHostOpen) {
    resetSubagentInspector();
    if (state.rightPanelTab === 'diff' || state.rightPanelTab === 'side') {
      prevRightPanelTab = state.rightPanelTab;
    }
    state.filePreview = {
      loading: true,
      error: null,
      data: null,
      requestedPath: cleanPath,
      line: null,
      endLine: null,
    };
    state.rightPanelUserToggled = true;
    state.rightPanelOpen = true;
    state.rightPanelTab = 'preview';
    lastSig.diff = '';
    store.notify(true);
  }

  try {
    const data = await api.readFilePreview({ path: cleanPath, cwd, threadId });
    if (canHostOpen && data?.path) {
      try {
        const hostRes = await global.sidecar.openFile(data.path);
        if (hostRes && hostRes.opened) {
          showToast(`已在 Antigravity 打开: ${data.name || cleanPath}`, 'success');
          return;
        }
      } catch {
        // fallback cleanly to built-in preview
      }
    }

    resetSubagentInspector();
    state.filePreview = {
      loading: false,
      error: null,
      data,
      requestedPath: cleanPath,
      line: Number.isInteger(data?.line) && data.line > 0 ? data.line : null,
      endLine: Number.isInteger(data?.endLine) && data.endLine > 0 ? data.endLine : null,
    };
    state.rightPanelUserToggled = true;
    state.rightPanelOpen = true;
    state.rightPanelTab = 'preview';
    lastSig.diff = '';
    store.notify(true);
    scrollPreviewTargetLineIntoView();
  } catch (err) {
    const msg = err?.message || '读取源码预览失败';
    if (!canHostOpen) {
      state.filePreview = {
        loading: false,
        error: msg,
        data: null,
        requestedPath: cleanPath,
        line: null,
        endLine: null,
      };
      lastSig.diff = '';
      store.notify(true);
    }
    showToast(msg, 'error');
  }
}

async function handleAbortActiveTurn() {
  const thread = getActiveThread(store.getState());
  if (!thread) return;
  try {
    await api.abortTurn(thread.id);
    showToast('已请求中止当前回合');
  } catch (err) {
    showToast(err?.message || '中止失败', 'error');
  }
}

async function handleApprovalDecision(approvalId, decision, extraPayload = null) {
  const state = store.getState();
  if (!approvalId || state.busyApprovals.has(approvalId)) return false;
  const target = state.pendingApprovals.find((a) => a.approvalId === approvalId);
  const isQuestion = target?.kind === 'user_input' || target?.kind === 'elicitation';
  state.busyApprovals.add(approvalId);
  store.notify(true);

  try {
    await api.resolveApproval(approvalId, decision, extraPayload);
    userInputDrafts.delete(approvalId);
    if (isQuestion) {
      showToast(decision === 'allow' ? '已提交回答' : '已跳过提问', 'success');
    } else {
      showToast(decision === 'allow' ? '已允许执行' : '已拒绝请求', 'success');
    }
    return true;
  } catch (err) {
    state.busyApprovals.delete(approvalId);
    store.notify(true);
    showToast(err?.message || (isQuestion ? '提交回答失败' : '审批响应失败'), 'error');
    return false;
  }
}

async function handleSubmitUserInput(approvalId) {
  const state = store.getState();
  const pending = state.pendingApprovals.find((a) => a.approvalId === approvalId);
  if (!pending) return;
  const questions = Array.isArray(pending.detail?.questions) ? pending.detail.questions : [];
  const draft = getOrCreateInputDraft(approvalId);
  const answers = {};
  const missing = [];

  for (const q of questions) {
    const entry = draft.answers[q.id] || {};
    const customText = String(entry.custom || '').trim();
    const selectedText = String(entry.selected || '').trim();
    const finalVal = customText || selectedText;
    if (finalVal) {
      answers[q.id] = [finalVal];
    } else {
      missing.push(q.header || q.question || q.id);
    }
  }

  if (questions.length > 0 && missing.length > 0) {
    showToast(`请先回答：${missing[0]}`, 'error');
    return;
  }

  await handleApprovalDecision(approvalId, 'allow', { answers });
}

async function handleSubmitElicitation(approvalId) {
  const state = store.getState();
  const pending = state.pendingApprovals.find((a) => a.approvalId === approvalId);
  if (!pending) return;
  const detail = pending.detail || {};
  const mode = detail.mode || 'form';
  if (mode === 'url') {
    await handleApprovalDecision(approvalId, 'allow', { content: null });
    return;
  }

  const draft = getOrCreateInputDraft(approvalId);
  const schema = detail.requestedSchema;
  const props = schema && typeof schema === 'object' && schema.properties && typeof schema.properties === 'object'
    ? schema.properties
    : null;
  const required = Array.isArray(schema?.required) ? schema.required : [];

  if (!props || Object.keys(props).length === 0) {
    const rawText = String(draft.form.__raw || '').trim();
    let content = {};
    if (rawText) {
      try {
        content = JSON.parse(rawText);
      } catch {
        content = { value: rawText };
      }
    }
    await handleApprovalDecision(approvalId, 'allow', { content });
    return;
  }

  const content = {};
  for (const [key, propSchema] of Object.entries(props)) {
    const raw = draft.form[key];
    const type = propSchema?.type;
    if (type === 'boolean') {
      content[key] = Boolean(raw);
    } else if (type === 'number' || type === 'integer') {
      if (raw !== undefined && raw !== '') {
        const num = Number(raw);
        if (!Number.isNaN(num)) content[key] = num;
      }
    } else if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
      content[key] = String(raw);
    }
    if (required.includes(key) && (content[key] === undefined || content[key] === '')) {
      showToast(`请填写必填项：${propSchema?.title || key}`, 'error');
      return;
    }
  }

  await handleApprovalDecision(approvalId, 'allow', { content });
}

async function handleAddProjectSubmit(rootPath, name, errorEl, submitBtn) {
  const trimmedPath = String(rootPath || '').trim();
  if (!trimmedPath) {
    if (errorEl) {
      errorEl.textContent = '请输入本地项目绝对路径';
      errorEl.classList.remove('hidden');
    }
    return;
  }

  if (submitBtn) submitBtn.disabled = true;
  if (errorEl) errorEl.classList.add('hidden');

  try {
    const project = await api.addProject({
      rootPath: trimmedPath,
      name: String(name || '').trim() || undefined,
    });
    const state = store.getState();
    if (!state.projects.some((p) => p.id === project.id)) {
      state.projects = [...state.projects, project];
    }
    state.activeProjectId = project.id;
    state.activeThreadId = null;
    state.addProjectModalOpen = false;
    store.notify(true);
    showToast(`已添加项目: ${project.name}`, 'success');
  } catch (err) {
    const msg = err?.message || '添加项目失败';
    if (errorEl) {
      errorEl.textContent = msg;
      errorEl.classList.remove('hidden');
    } else {
      showToast(msg, 'error');
    }
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

async function handleControlChange({ model, reasoningEffort, serviceTier, approvalsReviewer, permissionMode, workspaceMode, projectId }) {
  const state = store.getState();
  const thread = getActiveThread(state);
  let prefsChanged = false;

  if (!thread) {
    if (projectId !== undefined) {
      state.activeProjectId = projectId;
      const proj = getActiveProject(state);
      if (!canUseWorktree(proj).allowed) {
        state.draft.workspaceMode = 'direct';
      }
    }
    if (model !== undefined) {
      state.draft.model = model;
      prefsChanged = true;
      const supported = getSupportedEffortsForModel(state, model);
      if (state.draft.reasoningEffort && !supported.includes(state.draft.reasoningEffort)) {
        state.draft.reasoningEffort = '';
      }
      const tiers = getServiceTiersForModel(state, model);
      if (
        state.draft.serviceTier
        && state.draft.serviceTier !== 'default'
        && !tiers.some((t) => t.id === state.draft.serviceTier)
      ) {
        state.draft.serviceTier = '';
      }
    }
    if (reasoningEffort !== undefined) {
      state.draft.reasoningEffort = reasoningEffort;
      prefsChanged = true;
    }
    if (serviceTier !== undefined) {
      state.draft.serviceTier = serviceTier;
      prefsChanged = true;
    }
    if (approvalsReviewer !== undefined) {
      state.draft.approvalsReviewer = approvalsReviewer;
      prefsChanged = true;
    }
    if (permissionMode !== undefined) {
      state.draft.permissionMode = permissionMode;
    }
    if (workspaceMode !== undefined) {
      state.draft.workspaceMode = workspaceMode;
    }
    if (prefsChanged) {
      store.persistDraftPrefs?.();
    }
    store.notify(true);
    return;
  }

  const patch = {};
  if (model !== undefined) {
    patch.model = model;
    state.draft.model = model;
    prefsChanged = true;
    const supported = getSupportedEffortsForModel(state, model);
    if (thread.reasoningEffort && !supported.includes(thread.reasoningEffort)) {
      patch.reasoningEffort = '';
      state.draft.reasoningEffort = '';
    }
    const tiers = getServiceTiersForModel(state, model);
    if (
      thread.serviceTier
      && thread.serviceTier !== 'default'
      && !tiers.some((t) => t.id === thread.serviceTier)
    ) {
      patch.serviceTier = null;
      state.draft.serviceTier = '';
    }
  }
  if (reasoningEffort !== undefined) {
    patch.reasoningEffort = reasoningEffort;
    state.draft.reasoningEffort = reasoningEffort;
    prefsChanged = true;
  }
  if (serviceTier !== undefined) {
    patch.serviceTier = serviceTier || null;
    state.draft.serviceTier = serviceTier || '';
    prefsChanged = true;
  }
  if (approvalsReviewer !== undefined) {
    patch.approvalsReviewer = approvalsReviewer || null;
    state.draft.approvalsReviewer = approvalsReviewer || '';
    prefsChanged = true;
  }
  if (permissionMode !== undefined) {
    patch.permissionMode = permissionMode;
    state.draft.permissionMode = permissionMode;
  }
  if (prefsChanged) {
    store.persistDraftPrefs?.();
  }

  try {
    const updated = await api.updateThread(thread.id, patch);
    store.upsertThread(updated);
  } catch (err) {
    showToast(err?.message || '更新配置失败', 'error');
    store.notify(true);
  }
}

async function handleSaveInlineRename(threadId, newTitle) {
  const state = store.getState();
  if (state.editingThreadId === threadId) {
    state.editingThreadId = null;
  }
  const thread = state.threads.find((t) => t.id === threadId);
  const trimmed = String(newTitle || '').trim();
  if (!thread || !trimmed || trimmed === thread.title) {
    store.notify(true);
    return;
  }
  try {
    const updated = await api.updateThread(threadId, { title: trimmed });
    store.upsertThread(updated);
  } catch (err) {
    showToast(err?.message || '重命名失败', 'error');
    store.notify(true);
  }
}

async function handleConfirmDeleteThread(threadId, removeWorktree) {
  const state = store.getState();
  try {
    await api.deleteThread(threadId, removeWorktree);
    state.deleteThreadTarget = null;
    state.threads = state.threads.filter((t) => t.id !== threadId);
    state.turnsByThread.delete(threadId);
    if (state.activeThreadId === threadId) {
      const next = state.threads.find((t) => t.projectId === state.activeProjectId && !t.archived) || null;
      state.activeThreadId = next ? next.id : null;
      if (state.activeThreadId) {
        loadThreadDetail(state.activeThreadId, { silent: true });
      }
    }
    store.notify(true);
    showToast('对话已删除');
  } catch (err) {
    showToast(err?.message || '删除对话失败', 'error');
  }
}

async function handleWorktreeAction(mode) {
  const state = store.getState();
  const thread = getActiveThread(state);
  if (!thread) return;

  state.diff.actionBusy = true;
  state.diff.actionResult = null;
  store.notify(true);

  try {
    if (mode === 'cleanup') {
      await api.cleanupWorktree(thread.id);
      state.diff.actionResult = { ok: true, message: 'Worktree 与临时分支已清理' };
      await loadThreadDetail(thread.id, { silent: true });
      await refreshThreadDiff(thread.id, { silent: true });
    } else if (mode === 'patch') {
      const res = await api.mergeWorktree(thread.id, { mode: 'patch' });
      state.diff.actionResult = res;
      if (res.ok && res.patch !== undefined) {
        state.patchModal = {
          patch: res.patch || '',
          branch: thread.worktreeBranch || 'worktree',
        };
      }
    } else if (mode === 'merge') {
      const res = await api.mergeWorktree(thread.id, { mode: 'merge', cleanup: false });
      state.diff.actionResult = res;
      if (res.ok) {
        await refreshThreadDiff(thread.id, { silent: true });
      }
    }
  } catch (err) {
    state.diff.actionResult = {
      ok: false,
      code: err?.code || '',
      error: err?.message || 'Worktree 操作失败',
    };
  } finally {
    state.diff.actionBusy = false;
    store.notify(true);
  }
}

function buildThreadSummaryText(state) {
  const thread = getActiveThread(state);
  if (!thread) return '';
  const project = state.projects.find((p) => p.id === thread.projectId);
  const turns = getActiveTurns(state);
  const lines = [
    `# Codex Deck 对话摘要: ${thread.title}`,
    `- 项目: ${project?.name || ''} (${project?.rootPath || thread.cwd})`,
    `- 工作目录: ${thread.cwd}`,
    `- 模型: ${thread.model || 'default'}${thread.reasoningEffort ? ` / effort: ${thread.reasoningEffort}` : ''} / 权限: ${thread.permissionMode}`,
  ];
  if (thread.providerThreadId) {
    lines.push(`- 恢复命令: \`codex resume ${thread.providerThreadId}\``);
  }
  lines.push('');

  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i];
    lines.push(`## 回合 ${i + 1} (${turn.status})`);
    lines.push(`**用户**: ${turn.prompt}`);
    const texts = [];
    const files = new Set();
    for (const ev of turn.events || []) {
      if (ev.type === 'text_delta' && ev.text) texts.push(ev.text);
      if (ev.type === 'file_change' && ev.path) files.add(`${ev.kind}: ${ev.path}`);
    }
    if (texts.length) {
      lines.push(`**Codex**:\n${texts.join('')}`);
    }
    if (files.size) {
      lines.push(`**变更文件**: ${Array.from(files).join(', ')}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

// =========================================================================
// Rendering Functions
// =========================================================================

function renderAll(state) {
  renderSidebar(state);
  renderSidebarFooter(state);
  renderTopbar(state);
  renderDiagnosticBanner(state);
  renderGoalBanner(state);
  syncChatStageEmptyState(state);
  scheduleChatRender(state);
  renderTurnRail(state);
  renderStickyApprovals(state);
  renderComposerContextStrip(state);
  renderComposerQueueTray(state);
  renderComposerControls(state);
  renderComposerActions(state);
  renderDiffDrawer(state);
  renderGlobalStatusBar(state);
  renderModalLayer(state);
  renderToast(state);
}

function extractTurnReplyText(turn) {
  if (!turn || !Array.isArray(turn.events)) return '';
  const texts = [];
  for (const ev of turn.events) {
    if (ev && ev.type === 'text_delta' && ev.text) {
      texts.push(ev.text);
    }
  }
  return texts.join('').trim();
}

function getModelShortLabel(modelSlug, state) {
  const raw = String(modelSlug || '').trim();
  if (!raw || raw === 'default') return '';
  const found = Array.isArray(state?.models)
    ? state.models.find((m) => (m.model || m.id) === raw)
    : null;
  return found?.displayName || found?.model || raw;
}

function buildSidebarBodyHtml(state) {
  const rawQuery = sidebarSearchQuery.trim().toLowerCase();
  const isFiltering = rawQuery.length > 0;

  if (state.projects.length === 0) {
    return `
      <div class="sidebar-empty">
        <span>尚未添加本地项目</span>
        <button type="button" class="btn btn-primary btn-xs" data-action="open-add-project">+ 添加项目</button>
      </div>
    `;
  }

  const groups = [];
  for (const proj of state.projects) {
    const allProjThreads = state.threads.filter(
      (t) => t.projectId === proj.id && !t.archived,
    );
    const projectMatches = isFiltering && String(proj.name || '').toLowerCase().includes(rawQuery);
    const visibleThreads = isFiltering
      ? (projectMatches
          ? allProjThreads
          : allProjThreads.filter((t) => String(t.title || '新对话').toLowerCase().includes(rawQuery)))
      : allProjThreads;

    if (isFiltering && visibleThreads.length === 0) {
      continue;
    }

    const isActiveProj = state.activeProjectId === proj.id;
    const isGroupCollapsed = !isFiltering && collapsedProjectIds.has(proj.id);

    let collapsedStatusDotHtml = '';
    if (isGroupCollapsed) {
      const hasPendingApproval = allProjThreads.some(
        (t) => getPendingCountForThread(state, t.id) > 0 || t.status === 'waiting_approval',
      );
      const hasRunning = allProjThreads.some((t) => t.status === 'running');
      if (hasPendingApproval) {
        collapsedStatusDotHtml = '<span class="cmd-status-dot is-warn project-status-dot" title="包含待审批对话"></span>';
      } else if (hasRunning) {
        collapsedStatusDotHtml = '<span class="cmd-status-dot is-running project-status-dot" title="包含运行中对话"></span>';
      }
    }

    let threadsHtml = '';
    if (!isGroupCollapsed) {
      if (visibleThreads.length === 0) {
        threadsHtml = `<div class="meta-dim" style="padding: 4px 8px;">暂无对话</div>`;
      } else {
        const items = visibleThreads.map((t) => {
          const isActive = state.activeThreadId === t.id;
          const pendingCount = getPendingCountForThread(state, t.id);
          const dotStatus = pendingCount > 0 ? 'waiting_approval' : (t.status || 'idle');
          const unreadDone = !isActive && state.unreadDoneThreads ? state.unreadDoneThreads[t.id] : '';

          if (state.editingThreadId === t.id) {
            return `
              <li class="thread-item ${isActive ? 'is-active' : ''}">
                <input
                  type="text"
                  class="thread-rename-input"
                  data-rename-thread-id="${escapeHtml(t.id)}"
                  value="${escapeHtml(t.title)}"
                  aria-label="重命名对话"
                >
              </li>
            `;
          }

          return `
            <li
              class="thread-item ${isActive ? 'is-active' : ''} ${t.archived ? 'is-archived' : ''}"
              tabindex="0"
              data-action="select-thread"
              data-thread-id="${escapeHtml(t.id)}"
              aria-selected="${isActive ? 'true' : 'false'}"
              title="${escapeHtml(t.title)}"
            >
              <span class="thread-status-dot status-${escapeHtml(dotStatus)}"></span>
              <div class="thread-main">
                <div class="thread-title-row">
                  <span class="thread-title">${escapeHtml(t.title || '新对话')}</span>
                  ${unreadDone ? `<span class="thread-done-dot ${unreadDone === 'failed' ? 'is-fail' : 'is-ok'}" title="${unreadDone === 'failed' ? '后台任务已失败' : '后台任务已完成'}"></span>` : ''}
                  ${pendingCount > 0 ? `<span class="thread-approval-pill">需审批 ${pendingCount}</span>` : ''}
                </div>
                <div class="thread-meta-row">
                  ${t.workspaceMode === 'worktree' && t.worktreeBranch
                    ? `<span class="thread-wt-chip">${escapeHtml(t.worktreeBranch)}</span>`
                    : ''}
                  ${t.forkedFromThreadId
                    ? `<span class="thread-branch-chip" title="分支自「${escapeHtml(t.forkedFromTitle || '原对话')}」">${ICONS.branch}<span>分支</span></span>`
                    : ''}
                  <span>${escapeHtml(formatTime(t.updatedAt || t.createdAt))}</span>
                </div>
              </div>
              <div class="thread-row-actions">
                <button type="button" class="mini-icon-btn" data-action="rename-thread" data-thread-id="${escapeHtml(t.id)}" title="重命名 (F2)">${ICONS.edit}</button>
                <button type="button" class="mini-icon-btn" data-action="toggle-archive" data-thread-id="${escapeHtml(t.id)}" title="${t.archived ? '取消归档' : '归档'}">${t.archived ? ICONS.unarchive : ICONS.archive}</button>
                <button type="button" class="mini-icon-btn is-danger" data-action="ask-delete-thread" data-thread-id="${escapeHtml(t.id)}" title="删除对话">${ICONS.close}</button>
              </div>
            </li>
          `;
        });
        threadsHtml = `<ul class="thread-list">${items.join('')}</ul>`;
      }
    }

    const threadCount = isFiltering ? visibleThreads.length : allProjThreads.length;
    groups.push(`
      <section class="project-group ${isGroupCollapsed ? 'is-collapsed' : ''}">
        <div class="project-header ${isActiveProj ? 'is-active' : ''}">
          <button
            type="button"
            class="project-select-btn"
            data-action="toggle-project-collapse"
            data-project-id="${escapeHtml(proj.id)}"
            aria-expanded="${isGroupCollapsed ? 'false' : 'true'}"
            title="${escapeHtml(proj.rootPath)}"
          >
            <span class="project-chevron">${ICONS.chevron}</span>
            <span class="project-name">${escapeHtml(proj.name)}</span>
            ${threadCount > 0 ? `<span class="project-thread-count">(${threadCount})</span>` : ''}
            ${collapsedStatusDotHtml}
            ${proj.isGitRepo ? `<span class="project-git-tag">${escapeHtml(proj.defaultBranch || 'Git')}</span>` : ''}
          </button>
          <div class="project-actions">
            <button type="button" class="mini-icon-btn" data-action="new-thread-for-project" data-project-id="${escapeHtml(proj.id)}" title="在此项目新建对话">${ICONS.plus}</button>
            <button type="button" class="mini-icon-btn is-danger" data-action="remove-project" data-project-id="${escapeHtml(proj.id)}" title="从列表移除项目（不删本地文件）">${ICONS.close}</button>
          </div>
        </div>
        ${threadsHtml}
      </section>
    `);
  }

  if (isFiltering && groups.length === 0) {
    return `<div class="sidebar-search-empty">未找到匹配的对话</div>`;
  }

  return groups.join('');
}

function ensureSidebarChrome() {
  if (els.sidebarMain.querySelector('.sidebar-scroll')) return;
  els.sidebarMain.innerHTML = `
    <div class="sidebar-header">
      <div class="brand-title">
        ${ICONS.brand}
        <span>Codex Deck</span>
      </div>
      <div class="sidebar-header-actions">
        <button type="button" class="mini-icon-btn" data-action="open-add-project" title="添加本地项目">${ICONS.folder}</button>
        <button type="button" class="mini-icon-btn sidebar-close-btn" data-action="close-sidebar" title="关闭侧栏">${ICONS.close}</button>
      </div>
    </div>
    <div class="sidebar-primary-actions">
      <button type="button" class="btn sidebar-new-thread-cta" data-action="new-thread" title="新建对话">${ICONS.plus}<span>新建对话</span></button>
      <div class="sidebar-search-box">
        <span class="sidebar-search-icon">${ICONS.search}</span>
        <input
          id="sidebar-search-input"
          type="search"
          class="sidebar-search-input"
          placeholder="搜索项目或对话..."
          autocomplete="off"
          spellcheck="false"
          aria-label="搜索项目或对话"
        >
        <button type="button" class="mini-icon-btn sidebar-search-clear hidden" data-action="clear-sidebar-search" title="清除筛选">${ICONS.close}</button>
      </div>
    </div>
    <div class="sidebar-scroll"></div>
  `;
}

function syncSidebarChromeState(state) {
  const newThreadBtn = els.sidebarMain.querySelector('[data-action="new-thread"]');
  if (newThreadBtn) {
    newThreadBtn.disabled = state.projects.length === 0;
  }
  const searchInput = els.sidebarMain.querySelector('#sidebar-search-input');
  if (searchInput instanceof HTMLInputElement && document.activeElement !== searchInput && searchInput.value !== sidebarSearchQuery) {
    searchInput.value = sidebarSearchQuery;
  }
  const clearBtn = els.sidebarMain.querySelector('.sidebar-search-clear');
  if (clearBtn) {
    clearBtn.classList.toggle('hidden', sidebarSearchQuery.length === 0);
  }
}

function renderSidebarFooter(state) {
  if (!els?.sidebarFooter) return;
  const archivedCount = state.threads.filter((t) => t.archived).length;
  const sig = JSON.stringify({ archivedCount, isRestarting });
  if (sig === lastSig.sidebarFooter) return;
  lastSig.sidebarFooter = sig;

  els.sidebarFooter.innerHTML = `
    <button type="button" class="sidebar-footer-btn" data-action="open-archive-modal" title="查看已归档对话">${ICONS.archive}<span>归档</span>${archivedCount > 0 ? `<span class="sidebar-footer-badge">${archivedCount}</span>` : ''}</button>
    <button type="button" class="sidebar-footer-btn" data-action="open-cli-settings" title="Codex CLI 设置 (/settings)">${ICONS.settings}<span>设置</span></button>
    <button type="button" class="sidebar-footer-btn${isRestarting ? ' is-restarting' : ''}" data-action="restart-app" ${isRestarting ? 'disabled' : ''} title="重启 Codex Deck 并热加载">${ICONS.refresh}<span>重启</span></button>
  `;
}

function updateSidebarScrollOnly(state) {
  ensureSidebarChrome();
  syncSidebarChromeState(state);
  const scrollEl = els.sidebarMain.querySelector('.sidebar-scroll');
  if (scrollEl) {
    scrollEl.innerHTML = buildSidebarBodyHtml(state);
  }
  lastSig.sidebar = computeSidebarSig(state);
}

function computeSidebarSig(state) {
  return JSON.stringify({
    projects: state.projects.map((p) => [p.id, p.name, p.isGitRepo, p.defaultBranch]),
    threads: state.threads.map((t) => [
      t.id, t.projectId, t.title, t.status, t.archived, t.workspaceMode, t.worktreeBranch,
      getPendingCountForThread(state, t.id),
    ]),
    activeProjectId: state.activeProjectId,
    activeThreadId: state.activeThreadId,
    unreadDoneThreads: state.unreadDoneThreads,
    showArchived: state.showArchived,
    editingThreadId: state.editingThreadId,
    hasProjects: state.projects.length > 0,
    collapsedProjects: Array.from(collapsedProjectIds).sort(),
    sidebarSearchQuery,
  });
}

function renderSidebar(state) {
  const showBackdrop = state.layoutMode === 'narrow' && state.sidebarOpen;
  const isCollapsed = state.layoutMode === 'wide' && state.sidebarCollapsed;
  els.sidebarBackdrop.classList.toggle('hidden', !showBackdrop);
  els.sidebar.classList.toggle('is-open', state.sidebarOpen);
  els.sidebar.classList.toggle('is-collapsed', isCollapsed);
  els.leftResizer?.classList.toggle('hidden', isCollapsed || state.layoutMode === 'narrow');
  applyLeftSidebarWidth(state);

  // Preserve active rename input if user is currently typing a new title
  if (state.editingThreadId && els.sidebar.querySelector('.thread-rename-input')) {
    return;
  }

  const sig = computeSidebarSig(state);
  if (sig === lastSig.sidebar) return;
  lastSig.sidebar = sig;

  ensureSidebarChrome();
  syncSidebarChromeState(state);
  const scrollEl = els.sidebarMain.querySelector('.sidebar-scroll');
  if (scrollEl) {
    scrollEl.innerHTML = buildSidebarBodyHtml(state);
  }

  if (state.editingThreadId) {
    const renameInput = els.sidebarMain.querySelector('.thread-rename-input');
    if (renameInput) {
      renameInput.focus();
      renameInput.select();
    }
  }
}

function renderTopbar(state) {
  const thread = getActiveThread(state);
  const project = getActiveProject(state);
  const diffSummary = state.diff.threadId === thread?.id ? state.diff.data?.summary : null;
  const hasTurns = getActiveTurns(state).length > 0;
  const sideChatRunning = hasAnyRunningSideChat(state);
  const moreMenuOpen = state.openDropdown === 'threadMore';
  const cwdPath = thread?.cwd || project?.rootPath || '';

  const sig = JSON.stringify({
    layoutMode: state.layoutMode,
    sidebarCollapsed: state.sidebarCollapsed,
    sidebarOpen: state.sidebarOpen,
    rightPanelOpen: state.rightPanelOpen,
    rightPanelTab: state.rightPanelTab,
    isRestarting,
    sideChatRunning,
    sseStatus: state.sseStatus,
    moreMenuOpen,
    thread: thread ? [thread.id, thread.title, thread.cwd, thread.model, thread.permissionMode, thread.workspaceMode, thread.worktreeBranch, thread.providerThreadId, thread.status, thread.goal?.status || '', thread.goal?.objective || ''] : null,
    project: project ? [project.id, project.name, project.rootPath] : null,
    draft: [state.draft.model, state.draft.permissionMode],
    codexMode: state.codex?.mode || '',
    diffSummary,
    hasTurns,
  });

  if (sig === lastSig.topbar) return;
  lastSig.topbar = sig;

  const isNarrow = state.layoutMode === 'narrow';
  const leftExpanded = isNarrow ? state.sidebarOpen : !state.sidebarCollapsed;
  const titleText = thread
    ? thread.title || '新对话'
    : project ? `新对话 · ${project.name}` : 'Codex Deck';

  const currentModel = thread ? (thread.model || 'default') : (state.draft.model || 'default');
  const currentPerm = thread ? (thread.permissionMode || 'supervised') : (state.draft.permissionMode || 'supervised');

  const diffBadgeText = diffSummary
    ? `+${Number(diffSummary.additions || 0)} / -${Number(diffSummary.deletions || 0)}`
    : '改动';

  const moreItems = [];
  if (thread?.providerThreadId) {
    moreItems.push({
      action: 'fork-current-thread',
      icon: ICONS.branch,
      label: '从当前进度创建分支',
      desc: '保留原对话，创建独立分支 (/fork)',
      disabled: thread.status === 'running' || thread.status === 'waiting_approval',
    });
    moreItems.push({
      action: 'copy-resume',
      icon: ICONS.terminal,
      label: '复制 codex resume',
      desc: '在终端中继续当前会话',
      title: `codex resume ${thread.providerThreadId}`,
    });
  }
  if (cwdPath) {
    moreItems.push({
      action: 'copy-cwd',
      icon: ICONS.folder,
      label: '复制工作目录路径',
      desc: cwdPath,
      dataPath: cwdPath,
      title: cwdPath,
    });
  }
  if (thread && hasTurns) {
    moreItems.push({
      action: 'copy-summary',
      icon: ICONS.copy,
      label: '复制当前对话摘要',
      desc: '复制本会话要点摘要',
    });
  }

  const moreMenuHtml = moreItems.length > 0
    ? `
      <div class="topbar-more-wrap ${moreMenuOpen ? 'is-open' : ''}">
        <button
          type="button"
          class="btn btn-ghost btn-icon ${moreMenuOpen ? 'is-active-toggle' : ''}"
          data-action="toggle-dropdown"
          data-dropdown="threadMore"
          aria-haspopup="menu"
          aria-expanded="${moreMenuOpen ? 'true' : 'false'}"
          title="更多会话操作"
          aria-label="更多会话操作"
        >${ICONS.more}</button>
        ${moreMenuOpen
          ? `
            <div class="popover-menu is-align-right topbar-more-menu" role="menu">
              ${moreItems.map((item) => `
                <button
                  type="button"
                  role="menuitem"
                  class="popover-item ${item.disabled ? 'is-disabled' : ''}"
                  ${item.disabled ? 'disabled' : ''}
                  data-action="${escapeHtml(item.action)}"
                  ${item.dataPath ? `data-path="${escapeHtml(item.dataPath)}"` : ''}
                  title="${escapeHtml(item.title || item.desc || item.label)}"
                >
                  <span class="popover-item-icon">${item.icon || ''}</span>
                  <div class="popover-item-text">
                    <span class="popover-item-label">${escapeHtml(item.label)}</span>
                    ${item.desc ? `<span class="popover-item-desc">${escapeHtml(item.desc)}</span>` : ''}
                  </div>
                </button>
              `).join('')}
            </div>
          `
          : ''}
      </div>
    `
    : '';

  const sideActive = state.rightPanelOpen && state.rightPanelTab === 'side';
  const diffActive = state.rightPanelOpen && state.rightPanelTab === 'diff';

  const threadTitle = thread ? (thread.title || '新对话') : '新对话';
  els.topbar.innerHTML = `
    <div class="topbar-left">
      <button type="button" class="btn btn-ghost btn-icon ${leftExpanded ? 'is-active-toggle' : ''}" data-action="toggle-left-sidebar" title="${leftExpanded ? '收起左侧边栏' : '展开左侧边栏'}">${ICONS.panelLeft}</button>
      ${isNarrow || state.sidebarCollapsed
        ? `<button type="button" class="btn btn-ghost btn-xs" data-action="new-thread" ${state.projects.length ? '' : 'disabled'} title="新建对话">${ICONS.plus}<span class="topbar-btn-label">新建</span></button>`
        : ''}
      <div class="topbar-breadcrumb">
        ${project
          ? `<span class="topbar-crumb-project" title="${escapeHtml(cwdPath)}">${escapeHtml(project.name)}</span><span class="topbar-crumb-sep" aria-hidden="true">/</span>`
          : ''}
        <span class="topbar-title" title="${escapeHtml(titleText)}">${escapeHtml(threadTitle)}</span>
        ${thread?.workspaceMode === 'worktree' && thread?.worktreeBranch
          ? `<span class="badge badge-worktree">${escapeHtml(thread.worktreeBranch)}</span>`
          : ''}
        ${isNarrow
          ? `<span class="badge badge-neutral" title="当前模型与权限">${escapeHtml(currentModel)} · ${escapeHtml(currentPerm)}</span>`
          : ''}
      </div>
    </div>
    <div class="topbar-right">
      ${state.sseStatus === 'reconnecting'
        ? '<span class="badge badge-warn">重连中...</span>'
        : ''}
      ${!isNarrow && state.codex?.mode === 'exec-fallback'
        ? '<span class="badge badge-warn" title="app-server 不可用，已自动降级为 codex exec">兼容模式</span>'
        : ''}
      <button type="button" class="btn btn-xs ${thread?.goal ? 'btn-ghost topbar-goal-btn has-goal is-' + escapeHtml(getGoalStatusMeta(thread.goal.status).tone) : 'btn-ghost topbar-goal-btn'}" data-action="open-goal-modal" title="${thread?.goal ? `持续目标（${getGoalStatusMeta(thread.goal.status).label}）：${escapeHtml(thread.goal.objective)}` : '开启持续目标模式 (/goal)'}" aria-label="持续目标">${ICONS.target}${isNarrow ? '' : '<span class="topbar-btn-label">持续目标</span>'}${thread?.goal && (thread.goal.status === 'active' || thread.goal.status === 'paused') ? `<span class="goal-status-dot is-${escapeHtml(getGoalStatusMeta(thread.goal.status).tone)}"></span>` : ''}</button>
      <div class="topbar-seg-group" role="group" aria-label="右侧工作区">
        <button type="button" class="topbar-seg-btn ${sideActive ? 'is-active' : ''}" data-action="toggle-right-tab" data-tab="side" aria-pressed="${sideActive ? 'true' : 'false'}" title="侧边聊天 (/btw · 独立上下文不污染主对话)">${ICONS.sideChat}<span class="topbar-btn-label">侧边聊天</span>${sideChatRunning ? '<span class="cmd-status-dot is-running"></span>' : ''}</button>
        ${thread
          ? `<button type="button" class="topbar-seg-btn ${diffActive ? 'is-active' : ''}" data-action="toggle-right-tab" data-tab="diff" aria-pressed="${diffActive ? 'true' : 'false'}" title="查看文件改动与 Worktree">${ICONS.diff}<span class="topbar-btn-label">${escapeHtml(diffBadgeText)}</span></button>`
          : ''}
      </div>
      ${moreMenuHtml}
    </div>
  `;
}

function formatDurationCompact(totalSeconds) {
  const sec = Math.max(0, Math.round(Number(totalSeconds || 0)));
  if (sec < 60) return `${sec}s`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

function renderGoalBanner(state) {
  if (!els?.goalBanner) return;
  const thread = getActiveThread(state);
  const goal = thread?.goal || null;
  const sig = goal
    ? JSON.stringify([
        thread.id,
        goal.objective,
        goal.status,
        goal.tokenBudget,
        goal.tokensUsed,
        goal.timeUsedSeconds,
      ])
    : 'hidden';
  if (sig === lastSig.goalBanner) return;
  lastSig.goalBanner = sig;

  if (!goal) {
    els.goalBanner.classList.add('hidden');
    els.goalBanner.innerHTML = '';
    return;
  }

  const meta = getGoalStatusMeta(goal.status);
  const tokensUsed = Number(goal.tokensUsed || 0);
  const hasBudget = typeof goal.tokenBudget === 'number' && goal.tokenBudget > 0;
  const progressPct = hasBudget ? Math.min(100, Math.round((tokensUsed / goal.tokenBudget) * 100)) : 0;
  const tokenText = hasBudget
    ? `${formatCompactNumber(tokensUsed)} / ${formatCompactNumber(goal.tokenBudget)} tokens`
    : `${formatCompactNumber(tokensUsed)} tokens`;
  const timeText = formatDurationCompact(goal.timeUsedSeconds);
  const canTogglePause = goal.status === 'active' || goal.status === 'paused';

  els.goalBanner.classList.remove('hidden');
  els.goalBanner.innerHTML = `
    <div class="goal-banner-card is-${escapeHtml(meta.tone)}">
      <div class="goal-banner-main">
        <span class="goal-pill is-${escapeHtml(meta.tone)}">
          <span class="goal-status-dot is-${escapeHtml(meta.tone)}"></span>
          <span>${escapeHtml(meta.label)}</span>
        </span>
        <span class="goal-objective" title="${escapeHtml(goal.objective || '')}">${escapeHtml(goal.objective || '')}</span>
      </div>
      <div class="goal-banner-right">
        <span class="goal-progress" title="已用 Token：${tokensUsed}${hasBudget ? ` / 预算 ${goal.tokenBudget}` : ''} · 已耗时 ${timeText}">
          ${hasBudget
            ? `<span class="goal-progress-bar"><span class="goal-progress-fill is-${escapeHtml(meta.tone)}" style="width:${progressPct}%;"></span></span>`
            : ''}
          <span class="goal-progress-text">${escapeHtml(tokenText)} · ${escapeHtml(timeText)}</span>
        </span>
        <div class="goal-actions">
          ${canTogglePause
            ? `<button type="button" class="btn btn-ghost btn-xs" data-action="toggle-goal-pause" title="${goal.status === 'active' ? '暂停持续目标' : '恢复持续目标'}">${goal.status === 'active' ? `${ICONS.pause}<span>暂停</span>` : `${ICONS.play}<span>继续</span>`}</button>`
            : ''}
          <button type="button" class="btn btn-ghost btn-xs" data-action="open-goal-modal" title="编辑持续目标">编辑</button>
          <button type="button" class="btn btn-ghost btn-xs" data-action="clear-goal" title="清除持续目标">清除</button>
        </div>
      </div>
    </div>
  `;
}

function renderDiagnosticBanner(state) {
  const sig = JSON.stringify({
    authError: state.authError,
    codex: state.codex,
    layoutMode: state.layoutMode,
  });
  if (sig === lastSig.diagnostic) return;
  lastSig.diagnostic = sig;

  const blocks = [];

  if (state.authError) {
    blocks.push(`
      <div class="diag-card">
        <div class="diag-head">
          <span>Sidecar 访问鉴权失败</span>
          <button type="button" class="btn btn-xs" data-action="refresh-bootstrap">重试</button>
        </div>
        <div class="diag-meta">${escapeHtml(state.authError)}</div>
      </div>
    `);
  }

  if (state.codex && (!state.codex.available || state.codex.needsLogin)) {
    const isLogin = state.codex.available && state.codex.needsLogin;
    const title = isLogin ? 'Codex CLI 需要登录认证' : '未检测到可用的 Codex CLI';
    blocks.push(`
      <div class="diag-card ${isLogin ? 'is-warning' : ''}">
        <div class="diag-head">
          <span>${title}</span>
          <button type="button" class="btn btn-xs" data-action="refresh-bootstrap">重新检测</button>
        </div>
        <div class="diag-meta">
          检测路径：<code class="diag-code">${escapeHtml(state.codex.binPath || '未找到 codex 可执行文件')}</code>
        </div>
        ${state.codex.error
          ? `<div class="diag-meta">错误信息：${escapeHtml(state.codex.error)}</div>`
          : ''}
        <div class="diag-meta">
          指引：请在终端运行 <code class="diag-code">codex login</code> 完成登录（或确认 <code class="diag-code">codex --version</code> 可正常执行，自定义路径可通过环境变量 <code class="diag-code">CODEX_BIN</code> 指定）。
        </div>
      </div>
    `);
  }

  if (state.layoutMode === 'narrow' && state.codex?.available && !state.codex?.needsLogin && state.codex?.mode === 'exec-fallback') {
    blocks.push(`
      <div class="compat-strip">
        <span>兼容模式（不支持运行中审批与纠偏）</span>
      </div>
    `);
  }

  els.diagnostic.innerHTML = blocks.join('');
  els.diagnostic.classList.toggle('hidden', blocks.length === 0);
}

function scheduleChatRender(state) {
  if (chatRenderRaf !== null) return;
  chatRenderRaf = requestAnimationFrame(() => {
    chatRenderRaf = null;
    renderChatStream(state);
  });
}

function syncChatStageEmptyState(state) {
  if (!els?.chatStage) return;
  const thread = getActiveThread(state);
  const turns = thread ? getActiveTurns(state) : [];
  const hasActiveApproval = thread ? getActivePendingApprovals(state).length > 0 : false;
  const isEmptyStage = !state.loading && state.projects.length > 0 && turns.length === 0 && !hasActiveApproval;
  els.chatStage.classList.toggle('is-empty-stage', isEmptyStage);
}

function getTurnRailPreview(turn) {
  const raw = String(turn?.prompt || '').replace(/\s+/g, ' ').trim();
  if (raw) {
    return raw.length > 48 ? `${raw.slice(0, 47)}…` : raw;
  }
  const atts = Array.isArray(turn?.attachments) ? turn.attachments : [];
  if (atts.length > 0) {
    return `[附件] ${atts[0].name || '文件'}`;
  }
  return '（无文本）';
}

function updateActiveTurnRailItem() {
  if (!els?.turnRail || !els?.chatScroll || !els?.chatContent) return;
  if (els.turnRail.classList.contains('hidden')) return;
  const turnNodes = Array.from(els.chatContent.querySelectorAll('#turns-stream > [data-turn-id]'));
  if (turnNodes.length < 2) return;

  const scrollRect = els.chatScroll.getBoundingClientRect();
  const thresholdY = scrollRect.top + Math.min(120, Math.max(40, scrollRect.height * 0.25));
  let matchedId = turnNodes[turnNodes.length - 1].getAttribute('data-turn-id') || '';

  if (!isNearBottom(els.chatScroll)) {
    matchedId = turnNodes[0].getAttribute('data-turn-id') || '';
    for (const node of turnNodes) {
      const rect = node.getBoundingClientRect();
      if (rect.top <= thresholdY) {
        matchedId = node.getAttribute('data-turn-id') || matchedId;
      } else {
        break;
      }
    }
  }

  if (matchedId && matchedId !== activeTurnRailId) {
    activeTurnRailId = matchedId;
    const buttons = els.turnRail.querySelectorAll('.turn-rail-item');
    buttons.forEach((btn) => {
      btn.classList.toggle('is-active', btn.getAttribute('data-turn-id') === matchedId);
    });
  }
}

function renderTurnRail(state) {
  if (!els?.turnRail) return;
  const thread = getActiveThread(state);
  const turns = (!state.loading && state.projects.length > 0 && thread) ? getActiveTurns(state) : [];

  if (turns.length < 2) {
    if (lastSig.turnRail !== 'hidden') {
      lastSig.turnRail = 'hidden';
      activeTurnRailId = '';
      els.turnRail.classList.add('hidden');
      els.turnRail.innerHTML = '';
    }
    return;
  }

  if (!activeTurnRailId || !turns.some((t) => t.id === activeTurnRailId)) {
    activeTurnRailId = turns[turns.length - 1].id;
  }

  const sig = JSON.stringify({
    threadId: thread.id,
    activeTurnRailId,
    turns: turns.map((t) => [t.id, t.status, getTurnRailPreview(t)]),
  });
  if (sig === lastSig.turnRail) return;
  lastSig.turnRail = sig;

  els.turnRail.classList.remove('hidden');
  els.turnRail.innerHTML = turns.map((turn, idx) => {
    const isActive = turn.id === activeTurnRailId;
    const statusCls = turn.status === 'running'
      ? ' is-running'
      : ((turn.status === 'failed' || turn.status === 'error') ? ' is-failed' : '');
    const previewText = getTurnRailPreview(turn);
    return `
      <button type="button" class="turn-rail-item${isActive ? ' is-active' : ''}${statusCls}" data-action="jump-to-turn" data-turn-id="${escapeHtml(turn.id)}" aria-label="跳转到第 ${idx + 1} 轮">
        <span class="turn-rail-tick"></span>
        <span class="turn-rail-tooltip" role="tooltip">
          <span class="turn-rail-index">#${idx + 1}</span>
          <span class="turn-rail-preview">${escapeHtml(previewText)}</span>
        </span>
      </button>
    `;
  }).join('');
}

function renderChatStream(state) {
  const container = els.chatContent;
  const wasBottom = isNearBottom(els.chatScroll);
  syncChatStageEmptyState(state);

  if (state.loading) {
    renderedTurnsMeta.clear();
    delete container.dataset.threadId;
    delete container.dataset.viewSig;
    container.innerHTML = '<div class="drawer-empty">正在连接 Codex Deck...</div>';
    return;
  }

  if (state.projects.length === 0) {
    renderedTurnsMeta.clear();
    delete container.dataset.threadId;
    const wsKey = hostWorkspacePaths.join('|');
    const onboardSig = `onboard:${wsKey}:${state.codex?.codexHome || ''}`;
    const existingInputVal = container.querySelector('#onboard-root-path')?.value || '';
    if (container.dataset.viewSig !== onboardSig) {
      container.dataset.viewSig = onboardSig;
      const examplePath = hostWorkspacePaths[0] || getQuickFillExamplePath(state);
      const workspaceButtons = hostWorkspacePaths.length > 0
        ? `
          <div class="quick-fill-row">
            <span>当前 Antigravity 工作区：</span>
            ${hostWorkspacePaths.map((wp) => `
              <button type="button" class="chip-btn chip-btn-accent" data-action="add-workspace-direct" data-path="${escapeHtml(wp)}">+ ${escapeHtml(wp)}</button>
            `).join('')}
          </div>
        `
        : '';
      container.innerHTML = `
        <div class="onboarding-card">
          <div class="hero-badge">${ICONS.brand}<span>Codex Deck</span></div>
          <h2>选择本地项目，开始 Codex 对话</h2>
          <p class="onboarding-sub">
            直连本机 Codex CLI 与登录态，零主模型消耗；支持流式思考、运行中审批/纠偏与 Git Worktree 隔离。
          </p>
          <div class="folder-picker-bar">
            <button type="button" class="btn btn-primary" data-action="pick-native-dir" data-target="onboard">${ICONS.folder}<span>从资源管理器选择文件夹</span></button>
            <button type="button" class="btn" data-action="open-add-project">内置目录浏览器</button>
          </div>
          ${workspaceButtons}
          <form id="onboard-project-form" class="form-field" style="gap: 10px;">
            <div class="form-field">
              <label for="onboard-root-path">或直接输入项目绝对路径</label>
              <div class="path-input-row">
                <input id="onboard-root-path" type="text" class="text-input" value="${escapeHtml(existingInputVal)}" placeholder="/path/to/your/repo" autocomplete="off">
                <button type="button" class="btn btn-xs" data-action="quick-fill-onboard" data-path="${escapeHtml(examplePath)}">填入示例</button>
              </div>
            </div>
            <div class="form-field">
              <label for="onboard-name">显示名称（可选，默认取目录名）</label>
              <input id="onboard-name" type="text" class="text-input" placeholder="例如：my-app" autocomplete="off">
            </div>
            <div id="onboard-error" class="inline-alert inline-alert-error hidden"></div>
            <div>
              <button id="onboard-submit" type="submit" class="btn btn-primary">添加项目并开始</button>
            </div>
          </form>
        </div>
      `;
    }
    return;
  }

  const thread = getActiveThread(state);
  if (!thread) {
    renderedTurnsMeta.clear();
    delete container.dataset.threadId;
    const project = getActiveProject(state);
    const cwdPath = project?.rootPath || '';
    const isGit = Boolean(project?.isGitRepo);
    const gitLabel = isGit ? (project?.defaultBranch || 'Git') : '非 Git 目录';
    const draftSig = `draft-hero:${[project?.id || '', project?.name || '', cwdPath, isGit ? '1' : '0', project?.defaultBranch || ''].join('|')}`;
    if (container.dataset.viewSig !== draftSig) {
      container.dataset.viewSig = draftSig;
      container.innerHTML = `
        <div class="draft-hero">
          <h2 class="draft-hero-title">想让 Codex 帮你做什么？</h2>
          ${project
            ? `
              <div class="draft-hero-meta">
                <span class="draft-hero-path" title="${escapeHtml(cwdPath)}">${escapeHtml(project.name)}</span>
                <span class="draft-hero-sep" aria-hidden="true">·</span>
                <span class="draft-hero-git ${isGit ? 'is-git' : 'is-plain'}">${isGit ? ICONS.branch : ''}<span>${escapeHtml(gitLabel)}</span></span>
              </div>
            `
            : ''}
          <div class="draft-hero-prompts" aria-label="快捷提示词">
            <button type="button" class="draft-prompt-chip" data-action="fill-prompt" data-prompt="请梳理当前项目的目录结构、核心模块与运行入口。">梳理项目结构</button>
            <button type="button" class="draft-prompt-chip" data-action="fill-prompt" data-prompt="请检查当前项目中的潜在 Bug、边界条件与错误处理缺陷，并按优先级列出建议。">检查潜在 Bug</button>
            <button type="button" class="draft-prompt-chip" data-action="fill-prompt" data-prompt="请运行项目测试并分析结果；如有失败，请定位根因并给出修复方案。">运行并分析测试</button>
          </div>
        </div>
      `;
    }
    return;
  }

  const turns = getActiveTurns(state);
  const activeApprovals = getActivePendingApprovals(state);

  // Build or reset thread wrapper if switched thread or returning from draft/onboarding view
  if (container.dataset.threadId !== thread.id || !container.querySelector('#turns-stream')) {
    renderedTurnsMeta.clear();
    container.dataset.threadId = thread.id;
    delete container.dataset.viewSig;
    container.innerHTML = `<div id="turns-stream" class="turn-assistant-stream"></div>`;
  }

  const turnsStream = container.querySelector('#turns-stream');

  if (!turnsStream) return;

  if (turns.length === 0) {
    renderedTurnsMeta.clear();
    turnsStream.innerHTML = '<div class="drawer-empty">对话已创建，输入消息即可开始执行。</div>';
    return;
  }

  // Clear empty placeholder if present
  if (turnsStream.firstElementChild?.classList.contains('drawer-empty')) {
    turnsStream.innerHTML = '';
  }

  // Reconcile turn nodes incrementally so completed turns keep DOM & text selection
  const activeTurnIds = new Set(turns.map((t) => t.id));
  for (const child of Array.from(turnsStream.children)) {
    const tid = child.getAttribute('data-turn-id');
    if (tid && !activeTurnIds.has(tid)) {
      child.remove();
      renderedTurnsMeta.delete(tid);
    }
  }

  const threadBusy = thread.status === 'running' || thread.status === 'waiting_approval';
  for (let turnIndex = 0; turnIndex < turns.length; turnIndex += 1) {
    const turn = turns[turnIndex];
    const turnApprovalSig = activeApprovals
      .filter((a) => a.turnId === turn.id || !a.turnId)
      .map((a) => `${a.approvalId}:${state.busyApprovals.has(a.approvalId)}`)
      .join(',');
    const eventCount = Array.isArray(turn.events) ? turn.events.length : 0;
    const lastEventId = eventCount > 0 ? turn.events[eventCount - 1]?.id : '';
    const lastEventLen = eventCount > 0 ? String(turn.events[eventCount - 1]?.text ?? turn.events[eventCount - 1]?.chunk ?? '').length : 0;
    const prevTurn = turnIndex > 0 ? turns[turnIndex - 1] : null;
    const prevUsageSig = turn.usage?.isCumulative ? JSON.stringify(prevTurn?.usage || null) : '';
    const codexReplySig = `${state.codex?.available ? 1 : 0}:${state.codex?.needsLogin ? 1 : 0}:${state.codex?.supportsSteer ? 1 : 0}`;
    const turnSig = `${turn.status}|${eventCount}|${lastEventId}|${lastEventLen}|${turn.error || ''}|${JSON.stringify(turn.usage || null)}|${prevUsageSig}|${turn.model || thread?.model || ''}|${turn.startedAt || 0}|${turn.finishedAt || 0}|${turnApprovalSig}|${threadBusy ? 1 : 0}|${codexReplySig}|${turnIndex}`;

    let turnNode = turnsStream.querySelector(`[data-turn-id="${CSS.escape(turn.id)}"]`);
    if (turnNode && renderedTurnsMeta.get(turn.id) === turnSig) {
      continue;
    }

    if (!turnNode) {
      turnNode = document.createElement('article');
      turnNode.className = 'turn-card';
      turnNode.setAttribute('data-turn-id', turn.id);
      turnsStream.appendChild(turnNode);
    }

    renderedTurnsMeta.set(turn.id, turnSig);
    turnNode.innerHTML = renderTurnInnerHtml(turn, activeApprovals, state, { threadBusy, turnIndex, prevTurn });
  }

  if (wasBottom) {
    scrollToBottom(true);
  } else {
    els.scrollBottomBtn.classList.remove('hidden');
  }
  renderTurnRail(state);
  updateActiveTurnRailItem();
}

function renderActivityDetailItemHtml(block, state) {
  const isExpanded = state.expandedKeys.has(block.key);

  if (block.kind === 'thinking') {
    return `
      <details class="event-thinking is-nested" data-block-key="${escapeHtml(block.key)}"${isExpanded ? ' open' : ''}>
        <summary>
          ${ICONS.spark}
          <span>${block.streaming ? '正在思考...' : '思考过程'}</span>
          <span class="meta-dim">${block.text.length} 字符</span>
          ${ICONS.chevron}
        </summary>
        <div class="thinking-body">${renderMarkdown(block.text)}</div>
      </details>
    `;
  }

  if (block.kind === 'command') {
    const firstLine = (block.command || '').split('\n')[0] || '(命令)';
    const dotCls = block.running ? 'is-running' : (block.exitCode === 0 ? 'is-ok' : 'is-fail');
    const exitLabel = block.running
      ? '运行中'
      : (block.exitCode === null || block.exitCode === undefined ? '已结束' : `exit ${block.exitCode}`);
    const exitCls = block.running ? '' : (block.exitCode === 0 ? 'is-ok' : 'is-fail');

    const isFailed = !block.running && (
      (block.exitCode !== null && block.exitCode !== undefined && block.exitCode !== 0)
      || block.status === 'failed'
      || block.status === 'error'
    );

    return `
      <details class="event-command is-nested" data-block-key="${escapeHtml(block.key)}"${isExpanded ? ' open' : ''}>
        <summary class="${isFailed ? 'is-failed' : ''}">
          <span class="cmd-status-dot ${dotCls}"></span>
          <span class="cmd-summary-line" title="${escapeHtml(block.command)}">$ ${escapeHtml(firstLine)}</span>
          <span class="cmd-exit-pill ${exitCls}">${escapeHtml(exitLabel)}</span>
          ${ICONS.chevron}
        </summary>
        <div class="cmd-body">
          <div class="cmd-full-cmd">${escapeHtml(block.command)}${block.cwd ? `\ncwd: ${escapeHtml(block.cwd)}` : ''}</div>
          <pre class="cmd-output"><code>${escapeHtml(block.output || (block.running ? '等待命令输出...' : '(无输出)'))}</code></pre>
        </div>
      </details>
    `;
  }

  if (block.kind === 'file_change') {
    const kindCls = block.changeKind === 'create'
      ? 'kind-create'
      : block.changeKind === 'delete' ? 'kind-delete' : 'kind-modify';
    const kindLabel = block.changeKind === 'create'
      ? '新增'
      : block.changeKind === 'delete' ? '删除' : '修改';

    if (block.diff) {
      const fcFailed = block.status === 'failed' || block.status === 'error';
      return `
        <details class="event-file-change is-nested" data-block-key="${escapeHtml(block.key)}"${isExpanded ? ' open' : ''}>
          <summary class="${fcFailed ? 'is-failed' : ''}">
            <span class="fc-kind ${kindCls}">${kindLabel}</span>
            <span class="fc-path">${escapeHtml(block.path)}</span>
            <span class="meta-dim">Diff</span>
            ${ICONS.chevron}
          </summary>
          <div class="fc-diff-body">${renderUnifiedDiffHtml(block.diff)}</div>
        </details>
      `;
    }

    return `
      <div class="event-file-change is-nested">
        <div class="fc-summary">
          <span class="fc-kind ${kindCls}">${kindLabel}</span>
          <span class="fc-path">${escapeHtml(block.path)}</span>
        </div>
      </div>
    `;
  }

  if (block.kind === 'subagent') {
    const st = String(block.status || '').toLowerCase();
    const isRunning = st === 'running' || st === 'inprogress' || st === 'in_progress';
    const isFailed = st === 'failed' || st === 'error';
    const dotCls = isRunning ? 'is-running' : (isFailed ? 'is-fail' : 'is-ok');
    return `
      <div class="event-status-line${isFailed ? ' is-failed' : ''}">
        <span class="cmd-status-dot ${dotCls}"></span>
        <span>子代理 ${escapeHtml(block.label)}${block.model ? ` (${escapeHtml(block.model)})` : ''}</span>
      </div>
    `;
  }

  if (block.kind === 'approval') {
    return renderApprovalCardHtml({
      approvalId: block.approvalId,
      kind: block.approvalKind,
      summary: block.summary,
      detail: block.detail,
      pending: block.pending,
      decision: block.decision,
      answerSummary: block.answerSummary,
      busy: state.busyApprovals.has(block.approvalId),
      inDock: false,
    });
  }

  if (block.kind === 'status') {
    const isFailed = block.status === 'failed' || block.status === 'error' || block.level === 'error';
    return `<div class="event-status-line${isFailed ? ' is-failed' : ''}">• ${escapeHtml(block.message)}</div>`;
  }

  return '';
}

function renderPlanProgressHtml(plan, turnId, isTurnActive, state) {
  if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) return '';
  const total = plan.steps.length;
  let done = 0;
  let activeStep = null;
  for (const s of plan.steps) {
    const st = String(s.status || '').toLowerCase();
    if (st === 'completed' || st === 'done') done += 1;
    else if (!activeStep && (st === 'inprogress' || st === 'in_progress')) activeStep = s;
  }
  const pct = Math.round((done / total) * 100);
  const key = `${turnId}:plan-card`;
  const isExpanded = state.expandedKeys.has(key);
  const headline = activeStep
    ? `当前步骤：${activeStep.step}`
    : done === total
      ? `已完成全部 ${total} 个任务步骤`
      : `任务进度（${done}/${total}）`;

  return `
    <details class="plan-progress-card" data-block-key="${escapeHtml(key)}"${isExpanded ? ' open' : ''}>
      <summary class="plan-progress-summary">
        <span class="cmd-status-dot ${isTurnActive && done < total ? 'is-running' : 'is-ok'}"></span>
        <span class="plan-progress-title">${escapeHtml(headline)}</span>
        <span class="activity-chip">${done}/${total}</span>
        ${ICONS.chevron}
      </summary>
      <div class="plan-progress-bar-wrap">
        <div class="plan-progress-bar-fill" style="width:${pct}%"></div>
      </div>
      <div class="plan-progress-body">
        ${plan.explanation ? `<div class="plan-explanation">${escapeHtml(plan.explanation)}</div>` : ''}
        <ul class="plan-step-list">
          ${plan.steps.map((s) => {
            const st = String(s.status || '').toLowerCase();
            const isDone = st === 'completed' || st === 'done';
            const isCur = st === 'inprogress' || st === 'in_progress';
            const cls = isDone ? 'is-done' : isCur ? 'is-active' : 'is-pending';
            const mark = isDone ? '✓' : isCur ? '●' : '○';
            return `<li class="plan-step-item ${cls}"><span class="plan-step-mark">${mark}</span><span>${escapeHtml(s.step)}</span></li>`;
          }).join('')}
        </ul>
      </div>
    </details>
  `;
}

function formatWorkDuration(ms) {
  const num = Number(ms || 0);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num < 1000) return '不到 1 秒';
  const totalSec = Math.round(num / 1000);
  if (totalSec < 60) return `${totalSec} 秒`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`;
  }
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs} 小时 ${remMins} 分` : `${hrs} 小时`;
}

function renderActivityGroupHtml(group, state, turn = null, totalActivityGroups = 1) {
  const isExpanded = state.expandedKeys.has(group.key);
  const c = group.counts || {};
  const stepParts = [];
  if (c.commands > 0) {
    stepParts.push(`${c.commands} 条命令${c.failedCommands > 0 ? ` (${c.failedCommands} 失败)` : ''}`);
  }
  if (c.files > 0) {
    stepParts.push(`${c.files} 个文件`);
  }
  if (c.subagents > 0) {
    stepParts.push(`${c.subagents} 个子代理`);
  }
  if (c.resolvedApprovals > 0) {
    stepParts.push(`${c.resolvedApprovals} 次审批`);
  }
  if (stepParts.length === 0 && c.statuses > 0) {
    stepParts.push(`${c.statuses} 条状态`);
  }

  let durationMs = group.durationMs || 0;
  if (turn && totalActivityGroups === 1 && turn.startedAt && turn.finishedAt && turn.finishedAt > turn.startedAt) {
    durationMs = turn.finishedAt - turn.startedAt;
  } else if (group.isRunning && turn?.startedAt) {
    durationMs = Math.max(0, Date.now() - turn.startedAt);
  }
  const durationLabel = formatWorkDuration(durationMs);

  let headline = '';
  if (group.isRunning) {
    headline = group.latestAction
      ? `正在工作 · ${group.latestAction}`
      : '正在工作...';
  } else if (durationLabel) {
    headline = `工作了 ${durationLabel}`;
  } else {
    headline = `已完成 ${group.items.length} 项步骤`;
  }

  const tooltip = stepParts.length > 0 ? `${headline}（${stepParts.join(' · ')}）` : headline;

  return `
    <details class="activity-group ${group.isRunning ? 'is-running' : ''}" data-block-key="${escapeHtml(group.key)}"${isExpanded ? ' open' : ''}>
      <summary class="activity-group-summary" title="${escapeHtml(tooltip)}">
        ${group.isRunning ? '<span class="cmd-status-dot is-running"></span>' : ''}
        <span class="activity-group-title">${escapeHtml(headline)}</span>
        ${ICONS.chevron}
      </summary>
      <div class="activity-group-body">
        ${stepParts.length > 0 ? `<div class="activity-detail-meta">${escapeHtml(stepParts.join(' · '))}</div>` : ''}
        ${group.items.map((item) => renderActivityDetailItemHtml(item, state)).join('')}
      </div>
    </details>
  `;
}

function getCompactThinkingInlineText(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return null;
  if (/^(?:#{1,6}\s|>|[-*+]\s|\d+\.\s|```|~~~|-{3,}|\*{3,}|_{3,})/.test(trimmed)) {
    return null;
  }
  let candidate = trimmed;
  const boldMatch = candidate.match(/^\*\*([\s\S]+)\*\*$/);
  if (boldMatch && !boldMatch[1].includes('**')) {
    candidate = boldMatch[1].trim();
  } else {
    const underscoreBoldMatch = candidate.match(/^__([\s\S]+)__$/);
    if (underscoreBoldMatch && !underscoreBoldMatch[1].includes('__')) {
      candidate = underscoreBoldMatch[1].trim();
    }
  }
  if (!candidate) return null;
  const plain = candidate
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .trim();
  if (plain.length > 140) return null;
  return candidate;
}

function renderThinkingInlineHtml(block) {
  const text = String(block?.text || '').trim();
  if (!text) return '';
  const streamCls = block.streaming ? ' is-streaming' : '';
  const compactCandidate = getCompactThinkingInlineText(text);
  if (compactCandidate) {
    const renderedInline = renderMarkdown(compactCandidate).trim();
    const unwrapped = renderedInline.match(/^<p>([\s\S]*)<\/p>$/);
    if (unwrapped) {
      const label = block.streaming ? '正在思考' : '思考过程';
      return `<div class="thinking-inline is-compact${streamCls}"><span class="thinking-inline-label">${ICONS.spark}<span>${label}</span></span><span class="thinking-inline-sep" aria-hidden="true">·</span><span class="thinking-inline-inline-text">${unwrapped[1]}</span></div>`;
    }
  }
  return `
    <div class="thinking-inline is-multiline${streamCls}">
      <div class="thinking-inline-head">
        ${ICONS.spark}
        <span>${block.streaming ? '正在思考...' : '思考过程'}</span>
      </div>
      <div class="thinking-inline-body">${renderMarkdown(text)}</div>
    </div>
  `;
}

function computeProcessTraceStats(items = []) {
  let thinkingCount = 0;
  let activityCount = 0;
  let totalDurationMs = 0;
  let hasRunning = false;
  let hasError = false;

  for (const entry of items) {
    const b = entry?.block || entry;
    if (!b) continue;
    if (b.kind === 'thinking') {
      thinkingCount += 1;
      if (b.streaming) hasRunning = true;
    } else if (b.kind === 'activity_group') {
      const stepCount = Array.isArray(b.items) ? b.items.length : 1;
      activityCount += stepCount > 0 ? stepCount : 1;
      let dur = Number(b.durationMs);
      if (!Number.isFinite(dur) || dur <= 0) {
        const started = Number(b.startedAt || 0);
        const finished = Number(b.finishedAt || 0);
        dur = finished > started && started > 0 ? (finished - started) : 0;
      }
      if (dur > 0) totalDurationMs += dur;
      if (b.isRunning) hasRunning = true;
      if (b.hasError) hasError = true;
    }
  }

  return { thinkingCount, activityCount, totalDurationMs, hasRunning, hasError };
}

function renderFoldedProcessTraceHtml(items, traceKey, state, { isLivePrefix = false } = {}) {
  const { thinkingCount, activityCount, totalDurationMs, hasRunning } = computeProcessTraceStats(items);
  let summaryText = '';
  if (thinkingCount >= 2 && activityCount > 0) {
    summaryText = isLivePrefix
      ? `已完成 ${thinkingCount} 轮思考 · ${activityCount} 项步骤`
      : `思考 ${thinkingCount} 轮 · 执行 ${activityCount} 项步骤`;
  } else if (thinkingCount >= 2 && activityCount === 0) {
    summaryText = isLivePrefix
      ? `已完成 ${thinkingCount} 轮思考`
      : `思考了 ${thinkingCount} 轮`;
  } else if (activityCount > 0) {
    summaryText = isLivePrefix && thinkingCount === 1
      ? `已完成 1 轮思考 · ${activityCount} 项步骤`
      : `完成了 ${activityCount} 项步骤`;
  } else {
    summaryText = `思考了 ${Math.max(1, thinkingCount)} 轮`;
  }

  const durationLabel = totalDurationMs >= 1000 ? formatWorkDuration(totalDurationMs) : '';
  const fullLabel = durationLabel ? `${summaryText} · ${durationLabel}` : summaryText;
  const isOpen = Boolean(traceKey && state?.expandedKeys?.has(traceKey));

  return `
    <details class="process-trace-fold${isLivePrefix ? ' is-live-prefix' : ''}${hasRunning ? ' is-running' : ''}" data-block-key="${escapeHtml(traceKey)}"${isOpen ? ' open' : ''}>
      <summary class="process-trace-summary" title="${escapeHtml(fullLabel)}">
        <span class="process-trace-fold-icon" aria-hidden="true">${ICONS.spark}</span>
        ${hasRunning ? '<span class="cmd-status-dot is-running"></span>' : ''}
        <span class="process-trace-fold-label">${escapeHtml(fullLabel)}</span>
        ${ICONS.chevron}
      </summary>
      <div class="process-trace-body">
        ${items.map((x) => x.html).join('')}
      </div>
    </details>
  `;
}

function renderTurnBlocksWithProcessTraces(displayBlocks, renderBlock, { tracePrefix = 'turn', isTurnActive = false, state = null } = {}) {
  const segments = [];
  let processBuffer = [];

  const flushProcessBuffer = () => {
    if (processBuffer.length === 0) return;
    segments.push({ type: 'process', items: processBuffer });
    processBuffer = [];
  };

  for (const block of displayBlocks) {
    const html = renderBlock(block);
    if (!html) continue;
    if (block.kind === 'thinking' || block.kind === 'activity_group') {
      processBuffer.push({ block, html });
    } else {
      flushProcessBuffer();
      segments.push({ type: 'other', html });
    }
  }
  flushProcessBuffer();

  const parts = [];
  let traceIndex = 0;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.type !== 'process') {
      parts.push(seg.html);
      continue;
    }

    const items = seg.items;
    const isTrailing = i === segments.length - 1;
    const isLiveTail = isTurnActive && isTrailing;
    const traceKey = `${tracePrefix}:trace:${traceIndex}`;
    traceIndex += 1;

    const { thinkingCount } = computeProcessTraceStats(items);
    if (items.length <= 2 && (thinkingCount < 2 || isLiveTail)) {
      // Case A: Small trace (or 2-item live tail) stays inline
      parts.push(`<div class="process-trace">${items.map((x) => x.html).join('')}</div>`);
    } else if (isLiveTail && items.length >= 3) {
      // Case B: Live multi-round tail — fold earlier items, keep latest block visible
      const earlier = items.slice(0, -1);
      const latest = items[items.length - 1];
      const foldHtml = renderFoldedProcessTraceHtml(earlier, traceKey, state, { isLivePrefix: true });
      parts.push(`<div class="process-trace">${foldHtml}${latest.html}</div>`);
    } else {
      // Case C: Completed / historical multi-round trace
      const foldHtml = renderFoldedProcessTraceHtml(items, traceKey, state, { isLivePrefix: false });
      parts.push(`<div class="process-trace">${foldHtml}</div>`);
    }
  }

  return parts.join('');
}

function renderTurnInnerHtml(turn, activeApprovals, state, { threadBusy = false, prevTurn = null } = {}) {
  const isTurnActive = turn.status === 'running' || turn.status === 'waiting_approval';
  const rawBlocks = groupTurnEvents(turn.events || [], activeApprovals, turn.id, isTurnActive);
  const { plan, displayBlocks } = collapseTurnBlocks(rawBlocks, turn.id, isTurnActive);

  const planHtml = renderPlanProgressHtml(plan, turn.id, isTurnActive, state);
  const totalActivityGroups = displayBlocks.filter((b) => b.kind === 'activity_group').length;
  const codexReady = Boolean(state.codex?.available && !state.codex?.needsLogin);
  const hasPendingQuestion = activeApprovals.some(
    (a) => (a.turnId === turn.id || !a.turnId) && (a.kind === 'user_input' || a.kind === 'elicitation')
  );
  const canReplyQuickQuestion = codexReady && (
    (!isTurnActive && !threadBusy)
    || hasPendingQuestion
    || Boolean(state.codex?.supportsSteer)
  );
  const blocksHtml = renderTurnBlocksWithProcessTraces(displayBlocks, (block) => {
    if (block.kind === 'text') {
      return `<div class="event-markdown">${renderMarkdown(block.text)}</div>`;
    }
    if (block.kind === 'thinking') {
      return renderThinkingInlineHtml(block);
    }
    if (block.kind === 'approval') {
      return renderApprovalCardHtml({
        approvalId: block.approvalId,
        kind: block.approvalKind,
        summary: block.summary,
        detail: block.detail,
        pending: block.pending,
        decision: block.decision,
        answerSummary: block.answerSummary,
        busy: state.busyApprovals.has(block.approvalId),
        inDock: false,
      });
    }
    if (block.kind === 'agent_questions') {
      return renderAgentQuestionsHtml(block.questions, {
        canReply: canReplyQuickQuestion,
        isTurnActive,
        codexReady,
      });
    }
    if (block.kind === 'activity_group') {
      return renderActivityGroupHtml(block, state, turn, totalActivityGroups);
    }
    return '';
  }, {
    tracePrefix: `turn:${turn.id}`,
    isTurnActive,
    state,
  });

  const statusTextMap = {
    running: 'Codex 正在执行...',
    waiting_approval: hasPendingQuestion ? '等待你回答模型提问...' : '等待用户审批...',
    completed: '已完成',
    aborted: '已中止',
    failed: `失败${turn.error ? `: ${turn.error}` : ''}`,
  };
  const statusText = statusTextMap[turn.status] || turn.status;
  const statusBadgeCls = turn.status === 'failed'
    ? 'badge-error'
    : turn.status === 'waiting_approval'
      ? 'badge-warn'
      : turn.status === 'completed'
        ? 'badge-ok'
        : 'badge-neutral';

  const usage = turn.usage;
  let inTok = Number(usage?.inputTokens || 0);
  let outTok = Number(usage?.outputTokens || 0);
  let cachedTok = Number(usage?.cachedTokens || 0);
  const prevUsage = prevTurn?.usage;
  const isDeltaApplied = Boolean(
    usage?.isCumulative === true &&
    prevUsage?.isCumulative === true &&
    inTok >= Number(prevUsage.inputTokens || 0) &&
    outTok >= Number(prevUsage.outputTokens || 0) &&
    cachedTok >= Number(prevUsage.cachedTokens || 0)
  );
  if (isDeltaApplied) {
    inTok -= Number(prevUsage.inputTokens || 0);
    outTok -= Number(prevUsage.outputTokens || 0);
    cachedTok -= Number(prevUsage.cachedTokens || 0);
  }
  const totalTokens = isDeltaApplied
    ? (inTok + outTok)
    : (Number(usage?.totalTokens || 0) || (inTok + outTok));
  const cacheRate = computeCacheHitRate(inTok, cachedTok);
  const cacheHitLabel = formatCacheHitRate(inTok, cachedTok);
  const tokenBreakdownTitle = usage
    ? `输入 ${formatCount(inTok)} / 输出 ${formatCount(outTok)}${cachedTok > 0 ? ` / 缓存 ${formatCount(cachedTok)}` : ''}${cacheHitLabel ? `（缓存命中率 ${cacheHitLabel}）` : ''}`
    : '';
  const usageHtml = usage && turn.status === 'failed'
    ? `<span class="turn-usage-badge" title="${escapeHtml(tokenBreakdownTitle || 'Token 用量')}">in ${formatCount(inTok)} / out ${formatCount(outTok)}${cachedTok ? ` / cached ${formatCount(cachedTok)}` : ''}</span>`
    : '';

  const isTerminalForFooter = turn.status === 'completed' || turn.status === 'aborted';
  const replyText = isTerminalForFooter ? extractTurnReplyText(turn) : '';
  const turnDurationMs = isTerminalForFooter && turn.finishedAt && turn.startedAt && turn.finishedAt > turn.startedAt
    ? turn.finishedAt - turn.startedAt
    : 0;
  const turnDurationLabel = turnDurationMs > 0 ? formatWorkDuration(turnDurationMs) : '';
  const activeThread = getActiveThread(state);
  const modelLabel = isTerminalForFooter ? getModelShortLabel(turn.model || activeThread?.model, state) : '';
  const showAssistantFooter = isTerminalForFooter && (replyText.length > 0 || turnDurationMs > 0 || totalTokens > 0);
  const assistantFooterMetaParts = [];
  if (modelLabel) {
    assistantFooterMetaParts.push(`<span class="turn-footer-meta-item turn-footer-model">${escapeHtml(modelLabel)}</span>`);
  }
  if (turnDurationLabel) {
    assistantFooterMetaParts.push(`<span class="turn-footer-meta-item">${escapeHtml(turnDurationLabel)}</span>`);
  }
  if (cacheHitLabel) {
    assistantFooterMetaParts.push(`<span class="turn-footer-meta-item turn-footer-cache${cacheRate >= 70 ? ' is-good' : ''}" title="${escapeHtml(`缓存命中 ${formatCount(cachedTok)} / 总输入 ${formatCount(inTok)}`)}">缓存 ${escapeHtml(cacheHitLabel)}</span>`);
  }
  if (inTok > 0 || outTok > 0) {
    assistantFooterMetaParts.push(`<span class="turn-footer-meta-item" title="${escapeHtml(tokenBreakdownTitle)}">输入 ${formatCompactNumber(inTok)} / 输出 ${formatCompactNumber(outTok)}</span>`);
  } else if (totalTokens > 0) {
    assistantFooterMetaParts.push(`<span class="turn-footer-meta-item" title="${escapeHtml(tokenBreakdownTitle)}">${formatCompactNumber(totalTokens)} tokens</span>`);
  }
  const turnCompleteLineHtml = turn.status === 'completed' && replyText.length > 0
    ? '<div class="turn-complete-line" aria-hidden="true"></div>'
    : '';
  const assistantFooterHtml = showAssistantFooter
    ? `${turnCompleteLineHtml}<div class="assistant-turn-footer">
        ${replyText.length > 0
          ? `<button type="button" class="turn-footer-btn" data-action="copy-turn-reply" data-turn-id="${escapeHtml(turn.id)}" title="复制本轮完整回复">${ICONS.copy}<span>复制</span></button>`
          : '<span></span>'}
        ${assistantFooterMetaParts.length > 0
          ? `<div class="turn-footer-meta">${assistantFooterMetaParts.join('<span class="turn-footer-sep" aria-hidden="true">·</span>')}</div>`
          : ''}
      </div>`
    : '';

  const showStatusBadge = turn.status !== 'completed';
  const showFooter = showStatusBadge || Boolean(usageHtml);

  const turnAttachments = Array.isArray(turn.attachments) ? turn.attachments : [];
  const attachmentsHtml = turnAttachments.length > 0
    ? `<div class="user-attachments">
        ${turnAttachments.map((att) => `
          <button type="button" class="user-attachment-pill"${att.isImage ? '' : ` data-open-file="${escapeHtml(att.path)}"`} data-copy-path="${escapeHtml(att.path)}" title="${att.isImage ? `点击复制路径: ${escapeHtml(att.path)}` : `点击打开或预览源码: ${escapeHtml(att.path)}（右键/Shift+点击复制路径）`}">
            ${att.isImage ? ICONS.image : ICONS.file}
            <span>${escapeHtml(att.name)}</span>
          </button>
        `).join('')}
      </div>`
    : '';

  const actionDisabled = threadBusy ? ' disabled' : '';
  const revertTitle = threadBusy
    ? '当前回合执行中，请等待完成或中止后再回退'
    : '回退到此位置之前（撤销本轮及之后的对话）';
  const forkTitle = threadBusy
    ? '当前回合执行中，请等待完成或中止后再创建分支'
    : '从此位置创建持久化分支（保留到此轮对话）';
  const editTitle = threadBusy
    ? '当前回合执行中，请等待完成或中止后再编辑'
    : '回退到此位置并放回输入框重新编辑';

  return `
    ${turn.prompt || attachmentsHtml
      ? `<div class="user-msg-group">
          <div class="user-msg-card">
            <div class="user-msg-body">${attachmentsHtml}${turn.prompt ? `<p class="user-prompt-text">${escapeHtml(turn.prompt)}</p>` : ''}</div>
          </div>
          <div class="user-msg-actions">
            ${turn.startedAt ? `<span class="user-msg-time" title="${escapeHtml(formatFullDateTime(turn.startedAt))}">${escapeHtml(formatRelativeTime(turn.startedAt))}</span>` : ''}
            ${turn.prompt ? `<button type="button" class="user-msg-action-btn" data-action="copy-turn-prompt" data-turn-id="${escapeHtml(turn.id)}" title="复制指令">${ICONS.copy}</button>` : ''}
            <button type="button" class="user-msg-action-btn" data-action="ask-revert-turn" data-turn-id="${escapeHtml(turn.id)}" title="${escapeHtml(revertTitle)}"${actionDisabled}>${ICONS.unarchive}</button>
            <button type="button" class="user-msg-action-btn" data-action="fork-from-turn" data-turn-id="${escapeHtml(turn.id)}" title="${escapeHtml(forkTitle)}"${actionDisabled}>${ICONS.branch}</button>
            ${turn.prompt ? `<button type="button" class="user-msg-action-btn" data-action="edit-turn-prompt" data-turn-id="${escapeHtml(turn.id)}" title="${escapeHtml(editTitle)}"${actionDisabled}>${ICONS.edit}</button>` : ''}
          </div>
        </div>`
      : ''}
    <div class="turn-assistant-stream">
      ${planHtml}
      ${blocksHtml || (isTurnActive ? '<div class="activity-waiting"><span class="cmd-status-dot is-running"></span><span>正在等待 Codex 响应...</span></div>' : '')}
    </div>
    ${assistantFooterHtml}
    ${showFooter
      ? `<div class="turn-footer ${turn.status === 'completed' ? 'is-quiet' : ''}">
          ${showStatusBadge ? `<span class="badge ${statusBadgeCls}">${escapeHtml(statusText)}</span>` : '<span></span>'}
          ${usageHtml}
        </div>`
      : ''}
  `;
}

function renderAgentQuestionsHtml(questions, options = {}) {
  if (!Array.isArray(questions) || questions.length === 0) return '';
  const optsObj = typeof options === 'boolean'
    ? { canReply: !options, isTurnActive: options, codexReady: true }
    : (options || {});
  const canReply = optsObj.canReply !== false;
  const isTurnActive = Boolean(optsObj.isTurnActive);
  const codexReady = optsObj.codexReady !== false;
  const disabledAttr = canReply ? '' : ' disabled';
  const chipTitle = !codexReady
    ? 'Codex CLI 尚未就绪'
    : !canReply
      ? '当前模式不支持运行中快捷回复，请等待执行完成'
      : isTurnActive
        ? '点击立即向当前任务发送该回复'
        : '点击发送该回复';
  return `
    <div class="agent-questions-card">
      <div class="agent-questions-title">快捷回复</div>
      ${questions.map((q) => {
        const opts = Array.isArray(q.options) ? q.options : [];
        return `
          <div class="agent-question-row">
            <div class="agent-question-prompt">${escapeHtml(q.title)}</div>
            ${opts.length > 0
              ? `<div class="agent-question-chips">
                  ${opts.map((opt) => `
                    <button
                      type="button"
                      class="chip-btn"
                      data-action="answer-quick-question"
                      data-answer="${escapeHtml(opt)}"
                      title="${escapeHtml(chipTitle)}"
                      ${disabledAttr}
                    >${escapeHtml(opt)}</button>
                  `).join('')}
                </div>`
              : ''}
          </div>
        `;
      }).join('')}
    </div>
  `;
}

function renderUserInputCardHtml({ approvalId, summary, detail, pending, decision, answerSummary, busy, inDock }) {
  const questions = Array.isArray(detail?.questions) ? detail.questions : [];
  if (!pending) {
    const resolvedLabel = decision === 'allow' ? '已回答' : decision === 'deny' ? '已跳过' : '已结束';
    const resolvedCls = decision === 'allow' ? 'badge-ok' : 'badge-neutral';
    return `
      <div class="approval-card question-card is-resolved">
        <div class="approval-head">
          <span class="approval-summary" title="${escapeHtml(summary)}">${escapeHtml(formatSingleLineSummary(summary, 160))}</span>
          <span class="badge ${resolvedCls}">${resolvedLabel}</span>
        </div>
        ${answerSummary ? `<div class="question-resolved-answer">${escapeHtml(answerSummary)}</div>` : ''}
      </div>
    `;
  }

  if (!inDock) {
    return `
      <div class="approval-card question-card is-pending-inline">
        <div class="approval-head">
          <span class="approval-summary" title="${escapeHtml(summary)}">${escapeHtml(formatSingleLineSummary(summary, 160))}</span>
          <span class="badge badge-warn">模型提问 · 请在下方作答</span>
        </div>
        ${questions.length > 0
          ? `<div class="question-inline-preview">${questions.map((q) => escapeHtml(q.question || q.header)).filter(Boolean).join(' / ')}</div>`
          : ''}
      </div>
    `;
  }

  const draft = getOrCreateInputDraft(approvalId);
  const disabledAttr = busy ? ' disabled' : '';

  const questionsHtml = questions.map((q, idx) => {
    const entry = draft.answers[q.id] || { selected: '', custom: '' };
    const options = Array.isArray(q.options) && q.options.length > 0 ? q.options : null;
    const showInput = !options || q.isOther || Boolean(entry.custom);
    const inputType = q.isSecret ? 'password' : 'text';
    return `
      <div class="question-item" data-question-id="${escapeHtml(q.id)}">
        <div class="question-item-head">
          ${q.header ? `<span class="question-header-pill">${escapeHtml(q.header)}</span>` : `<span class="question-header-pill">问题 ${idx + 1}</span>`}
          <span class="question-item-text">${escapeHtml(q.question)}</span>
        </div>
        ${options
          ? `<div class="question-option-list">
              ${options.map((opt) => {
                const isSelected = entry.selected === opt.label && !entry.custom;
                return `
                  <button
                    type="button"
                    class="question-option-btn ${isSelected ? 'is-selected' : ''}"
                    data-action="select-question-option"
                    data-approval-id="${escapeHtml(approvalId)}"
                    data-question-id="${escapeHtml(q.id)}"
                    data-option-label="${escapeHtml(opt.label)}"
                    ${disabledAttr}
                  >
                    <span class="question-option-label">${escapeHtml(opt.label)}</span>
                    ${opt.description ? `<span class="question-option-desc">${escapeHtml(opt.description)}</span>` : ''}
                  </button>
                `;
              }).join('')}
            </div>`
          : ''}
        ${showInput
          ? `<input
              type="${inputType}"
              class="text-input question-input"
              data-question-input="1"
              data-approval-id="${escapeHtml(approvalId)}"
              data-question-id="${escapeHtml(q.id)}"
              value="${escapeHtml(entry.custom || '')}"
              placeholder="${options ? '或输入自定义回答...' : '请输入你的回答...'}"
              ${disabledAttr}
            />`
          : ''}
      </div>
    `;
  }).join('');

  return `
    <div class="approval-card question-card" data-question-card-id="${escapeHtml(approvalId)}">
      <div class="approval-head">
        <span class="approval-summary">${escapeHtml(formatSingleLineSummary(summary || 'Codex 需要你的回答', 180))}</span>
        <span class="badge badge-warn">等待回答</span>
      </div>
      <div class="question-list">${questionsHtml || '<div class="question-inline-preview">请直接在下方输入框输入你的回答并按 Enter 提交</div>'}</div>
      <div class="approval-actions">
        <button type="button" class="btn btn-primary btn-xs" data-action="submit-user-input" data-approval-id="${escapeHtml(approvalId)}"${disabledAttr}>提交回答</button>
        <button type="button" class="btn btn-ghost btn-xs" data-action="cancel-user-input" data-approval-id="${escapeHtml(approvalId)}"${disabledAttr}>跳过</button>
      </div>
    </div>
  `;
}

function renderElicitationCardHtml({ approvalId, summary, detail, pending, decision, answerSummary, busy, inDock }) {
  const mode = detail?.mode || 'form';
  if (!pending) {
    const resolvedLabel = decision === 'allow' ? '已提交' : decision === 'deny' ? '已拒绝' : '已结束';
    const resolvedCls = decision === 'allow' ? 'badge-ok' : 'badge-neutral';
    return `
      <div class="approval-card question-card is-resolved">
        <div class="approval-head">
          <span class="approval-summary" title="${escapeHtml(summary)}">${escapeHtml(formatSingleLineSummary(summary, 160))}</span>
          <span class="badge ${resolvedCls}">${resolvedLabel}</span>
        </div>
        ${answerSummary ? `<div class="question-resolved-answer">${escapeHtml(answerSummary)}</div>` : ''}
      </div>
    `;
  }

  if (!inDock) {
    return `
      <div class="approval-card question-card is-pending-inline">
        <div class="approval-head">
          <span class="approval-summary" title="${escapeHtml(summary)}">${escapeHtml(formatSingleLineSummary(summary, 160))}</span>
          <span class="badge badge-warn">MCP 提问 · 请在下方作答</span>
        </div>
      </div>
    `;
  }

  const draft = getOrCreateInputDraft(approvalId);
  const disabledAttr = busy ? ' disabled' : '';

  if (mode === 'url') {
    const href = safeExternalUrl(detail?.url);
    return `
      <div class="approval-card question-card" data-elicitation-card-id="${escapeHtml(approvalId)}">
        <div class="approval-head">
          <span class="approval-summary">${escapeHtml(formatSingleLineSummary(summary, 180))}</span>
          <span class="badge badge-warn">外部授权确认</span>
        </div>
        ${href ? `<a class="md-link elicitation-url" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(href)}</a>` : ''}
        <div class="approval-actions">
          <button type="button" class="btn btn-primary btn-xs" data-action="submit-elicitation" data-approval-id="${escapeHtml(approvalId)}"${disabledAttr}>确认继续</button>
          <button type="button" class="btn btn-ghost btn-xs" data-action="cancel-elicitation" data-approval-id="${escapeHtml(approvalId)}"${disabledAttr}>取消</button>
        </div>
      </div>
    `;
  }

  const schema = detail?.requestedSchema;
  const props = schema && typeof schema === 'object' && schema.properties && typeof schema.properties === 'object'
    ? schema.properties
    : null;
  const required = Array.isArray(schema?.required) ? schema.required : [];

  const fieldsHtml = props && Object.keys(props).length > 0
    ? Object.entries(props).map(([key, propSchema]) => {
        const label = propSchema?.title || key;
        const isReq = required.includes(key);
        const type = propSchema?.type;
        const val = draft.form[key] ?? propSchema?.default ?? '';
        if (type === 'boolean') {
          return `
            <label class="elicitation-check">
              <input
                type="checkbox"
                data-elicitation-input="1"
                data-approval-id="${escapeHtml(approvalId)}"
                data-field-key="${escapeHtml(key)}"
                ${val ? 'checked' : ''}
                ${disabledAttr}
              />
              <span>${escapeHtml(label)}${isReq ? ' *' : ''}</span>
            </label>
          `;
        }
        return `
          <div class="form-field">
            <label>${escapeHtml(label)}${isReq ? ' *' : ''}</label>
            <input
              type="${type === 'number' || type === 'integer' ? 'number' : 'text'}"
              class="text-input question-input"
              data-elicitation-input="1"
              data-approval-id="${escapeHtml(approvalId)}"
              data-field-key="${escapeHtml(key)}"
              value="${escapeHtml(String(val))}"
              placeholder="${escapeHtml(propSchema?.description || '')}"
              ${disabledAttr}
            />
          </div>
        `;
      }).join('')
    : `
      <input
        type="text"
        class="text-input question-input"
        data-elicitation-input="1"
        data-approval-id="${escapeHtml(approvalId)}"
        data-field-key="__raw"
        value="${escapeHtml(String(draft.form.__raw || ''))}"
        placeholder="输入文本或 JSON 回答..."
        ${disabledAttr}
      />
    `;

  return `
    <div class="approval-card question-card" data-elicitation-card-id="${escapeHtml(approvalId)}">
      <div class="approval-head">
        <span class="approval-summary">${escapeHtml(formatSingleLineSummary(summary, 180))}</span>
        <span class="badge badge-warn">MCP 表单输入</span>
      </div>
      <div class="elicitation-form">${fieldsHtml}</div>
      <div class="approval-actions">
        <button type="button" class="btn btn-primary btn-xs" data-action="submit-elicitation" data-approval-id="${escapeHtml(approvalId)}"${disabledAttr}>提交</button>
        <button type="button" class="btn btn-ghost btn-xs" data-action="cancel-elicitation" data-approval-id="${escapeHtml(approvalId)}"${disabledAttr}>拒绝</button>
      </div>
    </div>
  `;
}

function renderApprovalCardHtml({ approvalId, kind, summary, detail, pending, decision, answerSummary = '', busy, inDock = false }) {
  if (kind === 'user_input') {
    return renderUserInputCardHtml({ approvalId, summary, detail, pending, decision, answerSummary, busy, inDock });
  }
  if (kind === 'elicitation') {
    return renderElicitationCardHtml({ approvalId, summary, detail, pending, decision, answerSummary, busy, inDock });
  }

  const kindLabel = kind === 'network' ? '网络权限' : kind === 'file_write' ? '文件写入' : '命令执行';
  const detailText = formatDetailJson(detail);
  const compactSummary = formatSingleLineSummary(summary, 180);
  const isTruncated = String(summary || '').length > 180 || String(summary || '').includes('\n');

  if (!pending) {
    const resolvedLabel = decision === 'allow' ? '已允许' : decision === 'deny' ? '已拒绝' : '已结束';
    const resolvedCls = decision === 'allow' ? 'badge-ok' : decision === 'deny' ? 'badge-error' : 'badge-neutral';
    return `
      <div class="approval-card is-resolved">
        <div class="approval-head">
          <span class="approval-summary" title="${escapeHtml(summary)}">${escapeHtml(compactSummary)}</span>
          <span class="badge ${resolvedCls}">${resolvedLabel}</span>
        </div>
        ${isTruncated
          ? `<details class="approval-resolved-detail">
              <summary>查看完整内容</summary>
              <pre class="approval-detail">${escapeHtml(summary)}</pre>
            </details>`
          : ''}
      </div>
    `;
  }

  const disabledAttr = busy ? ' disabled' : '';
  return `
    <div class="approval-card">
      <div class="approval-head">
        <span class="approval-summary" title="${escapeHtml(summary)}">${escapeHtml(compactSummary)}</span>
        <span class="badge badge-warn">${escapeHtml(kindLabel)} · 待审批</span>
      </div>
      ${detailText ? `<pre class="approval-detail">${escapeHtml(detailText)}</pre>` : ''}
      <div class="approval-actions">
        <button type="button" class="btn btn-success btn-xs" data-action="approve-allow" data-approval-id="${escapeHtml(approvalId)}"${disabledAttr}>允许 (Allow)</button>
        <button type="button" class="btn btn-danger btn-xs" data-action="approve-deny" data-approval-id="${escapeHtml(approvalId)}"${disabledAttr}>拒绝 (Deny)</button>
      </div>
    </div>
  `;
}

function renderStickyApprovals(state) {
  const pending = getActivePendingApprovals(state);
  const sig = JSON.stringify(pending.map((a) => [a.approvalId, a.kind, state.busyApprovals.has(a.approvalId)]));
  if (sig === lastSig.approvals) return;
  lastSig.approvals = sig;

  if (pending.length === 0) {
    els.approvalDock.classList.add('hidden');
    els.approvalDock.innerHTML = '';
    syncChatStageEmptyState(state);
    return;
  }

  els.approvalDock.classList.remove('hidden');
  els.approvalDock.innerHTML = pending
    .map((a) => renderApprovalCardHtml({
      approvalId: a.approvalId,
      kind: a.kind,
      summary: a.summary,
      detail: a.detail,
      pending: true,
      decision: null,
      busy: state.busyApprovals.has(a.approvalId),
      inDock: true,
    }))
    .join('');
  syncChatStageEmptyState(state);
}

function renderPopoverMenuItems(dropdownId, items, selectedValue) {
  return items.map((item) => {
    const active = item.value === selectedValue;
    const disabled = Boolean(item.disabled);
    const itemTitle = item.title || item.desc || item.label || '';
    return `
      <button
        type="button"
        role="menuitemradio"
        aria-checked="${active ? 'true' : 'false'}"
        class="popover-item ${active ? 'is-selected' : ''} ${disabled ? 'is-disabled' : ''}"
        ${disabled ? 'disabled' : ''}
        data-action="select-dropdown-item"
        data-dropdown="${escapeHtml(dropdownId)}"
        data-value="${escapeHtml(item.value)}"
        title="${escapeHtml(itemTitle)}"
      >
        <div class="popover-item-text">
          <span class="popover-item-label">${escapeHtml(item.label)}</span>
          ${item.desc ? `<span class="popover-item-desc">${escapeHtml(item.desc)}</span>` : ''}
        </div>
        <span class="popover-item-check">${active ? ICONS.check : ''}</span>
      </button>
    `;
  }).join('');
}

function renderPopoverDropdown({ id, label, title, icon = '', items = [], sections = null, selectedValue = '', isOpen, align = 'left' }) {
  const isSectioned = Array.isArray(sections) && sections.length > 0;
  const menuBody = isSectioned
    ? sections.map((sec, idx) => `
        ${idx > 0 ? '<div class="popover-divider" role="separator"></div>' : ''}
        ${sec.title ? `<div class="popover-section-label">${escapeHtml(sec.title)}</div>` : ''}
        ${renderPopoverMenuItems(sec.dropdown || id, sec.items || [], sec.selectedValue ?? selectedValue)}
      `).join('')
    : renderPopoverMenuItems(id, items, selectedValue);

  const menuHtml = isOpen
    ? `
      <div class="popover-menu ${align === 'right' ? 'is-align-right' : ''} ${isSectioned ? 'is-sectioned' : ''}" role="menu">
        ${menuBody}
      </div>
    `
    : '';

  return `
    <div class="pill-select-wrap ${isOpen ? 'is-open' : ''}">
      <button
        type="button"
        class="pill-select-trigger ${isOpen ? 'is-open' : ''}"
        data-action="toggle-dropdown"
        data-dropdown="${escapeHtml(id)}"
        aria-haspopup="menu"
        aria-expanded="${isOpen ? 'true' : 'false'}"
        title="${escapeHtml(title)}"
      >
        ${icon}
        <span class="pill-select-label">${escapeHtml(label)}</span>
        ${ICONS.chevronDown}
      </button>
      ${menuHtml}
    </div>
  `;
}

function renderComposerContextStrip(state) {
  if (!els?.composerContextStrip) return;
  const thread = getActiveThread(state);
  const project = getActiveProject(state);
  const wt = canUseWorktree(project);
  const telemetry = thread ? getThreadTelemetry(state) : null;
  const totalTokens = telemetry ? telemetry.usage.totalTokens : 0;
  const cw = telemetry ? telemetry.usage.contextWindow : 0;
  const usedForCw = telemetry ? (telemetry.usage.lastTotalTokens || totalTokens) : 0;
  const cwPct = cw > 0 ? Math.min(100, Math.round((usedForCw / cw) * 100)) : 0;
  const cacheHitLabel = telemetry && telemetry.usage.cacheHitRate !== null
    ? `${telemetry.usage.cacheHitRate.toFixed(1)}%`
    : '';

  const sig = JSON.stringify({
    threadId: thread?.id || null,
    workspaceMode: thread?.workspaceMode || state.draft.workspaceMode,
    worktreeBranch: thread?.worktreeBranch || '',
    projectId: project?.id || null,
    projectName: project?.name || '',
    cwd: thread?.cwd || project?.rootPath || '',
    projects: state.projects.map((p) => [p.id, p.name, p.rootPath, p.isGitRepo, p.hasCommits]),
    wt,
    openDropdown: state.openDropdown === 'project' ? 'project' : null,
    totalTokens,
    usedForCw,
    cw,
    cwPct,
    cacheHitLabel,
  });

  if (sig === lastSig.composerContext) return;
  lastSig.composerContext = sig;

  let projectCtrlHtml = '';
  if (!thread && state.projects.length > 0) {
    const projectItems = state.projects.map((p) => ({
      value: p.id,
      label: p.name,
      desc: p.rootPath,
    }));
    projectCtrlHtml = renderPopoverDropdown({
      id: 'project',
      label: project?.name || '选择项目',
      title: project?.rootPath || '切换当前项目',
      icon: ICONS.folder,
      items: projectItems,
      selectedValue: project?.id || '',
      isOpen: state.openDropdown === 'project',
    });
  } else if (thread && project) {
    const cwdPath = thread.cwd || project.rootPath || '';
    projectCtrlHtml = `<span class="composer-ctx-chip" title="${escapeHtml(cwdPath)}">${ICONS.folder}<span>${escapeHtml(project.name)}</span></span>`;
  } else if (state.projects.length === 0) {
    projectCtrlHtml = `<button type="button" class="pill-toggle-btn" data-action="open-add-project">${ICONS.folder}<span>添加项目</span></button>`;
  }

  let worktreeCtrlHtml = '';
  if (!thread && wt.allowed) {
    const active = state.draft.workspaceMode === 'worktree';
    worktreeCtrlHtml = `
      <button
        type="button"
        class="pill-toggle-btn ${active ? 'is-active' : ''}"
        data-action="toggle-worktree-pill"
        title="${escapeHtml(wt.reason)}"
        aria-pressed="${active ? 'true' : 'false'}"
      >
        ${ICONS.branch}
        <span>Worktree</span>
      </button>
    `;
  } else if (thread && thread.workspaceMode === 'worktree' && thread.worktreeBranch) {
    worktreeCtrlHtml = `<span class="badge badge-worktree" title="当前对话运行于独立 Worktree">${escapeHtml(thread.worktreeBranch)}</span>`;
  }

  let meterHtml = '';
  if (thread && (cw > 0 || totalTokens > 0)) {
    const levelCls = cwPct > 90 ? 'is-danger' : cwPct > 75 ? 'is-high' : '';
    const meterText = cw > 0
      ? `上下文 ${formatCompactNumber(usedForCw)} · ${cwPct}%`
      : `Token ${formatCompactNumber(totalTokens)}`;
    const meterTipBase = cw > 0
      ? `上下文窗口 ${formatCompactNumber(usedForCw)} / ${formatCompactNumber(cw)} (${cwPct}%)`
      : `累计 Token ${totalTokens}`;
    const meterTip = cacheHitLabel ? `${meterTipBase} · 缓存命中率 ${cacheHitLabel}` : meterTipBase;
    meterHtml = `
      <span class="composer-ctx-meter ${levelCls}" title="${escapeHtml(meterTip)}">
        ${cw > 0 ? `<span class="composer-ctx-track"><span class="composer-ctx-fill ${levelCls}" style="width:${cwPct}%"></span></span>` : ''}
        <span>${escapeHtml(meterText)}</span>
      </span>
    `;
  }

  els.composerContextStrip.innerHTML = `
    <div class="composer-ctx-left">${projectCtrlHtml}${worktreeCtrlHtml}</div>
    <div class="composer-ctx-right">${meterHtml}</div>
  `;
}

function renderComposerControls(state) {
  const thread = getActiveThread(state);
  const project = getActiveProject(state);
  const currentModel = thread ? (thread.model || 'default') : (state.draft.model || 'default');
  const currentEffort = thread ? (thread.reasoningEffort || '') : (state.draft.reasoningEffort || '');
  const currentServiceTier = thread ? (thread.serviceTier || '') : (state.draft.serviceTier || '');
  const currentReviewer = thread ? (thread.approvalsReviewer || '') : (state.draft.approvalsReviewer || '');
  const currentPermission = thread ? (thread.permissionMode || 'supervised') : (state.draft.permissionMode || 'supervised');
  const effortOptions = getReasoningEffortOptionsForModel(state, currentModel);
  const serviceTiers = getServiceTiersForModel(state, currentModel);
  const effectiveDefaultSlug = getEffectiveDefaultModelSlug(state);
  const effectiveDefaultEffort = getEffectiveDefaultReasoningEffort(state, currentModel);
  const effectiveDefaultTier = getEffectiveDefaultServiceTier(state, currentModel);
  const effectiveDefaultReviewer = getEffectiveDefaultApprovalsReviewer(state);
  const codexMode = state.codex?.mode || '';
  const wt = canUseWorktree(project);

  const sig = JSON.stringify({
    threadId: thread?.id || null,
    models: state.models.map((m) => [
      m.id,
      m.model,
      m.displayName,
      m.isDefault,
      m.defaultReasoningEffort,
      m.supportedReasoningEfforts,
      m.reasoningEffortOptions,
      m.serviceTiers,
      m.defaultServiceTier,
    ]),
    cliConfig: state.cliSettings?.config || null,
    permissionProfiles: state.cliSettings?.permissionProfiles || [],
    codexMode,
    currentModel,
    currentEffort,
    currentServiceTier,
    currentReviewer,
    currentPermission,
    openDropdown: state.openDropdown && state.openDropdown !== 'project' && state.openDropdown !== 'statusSubagents' && state.openDropdown !== 'statusTokens'
      ? state.openDropdown
      : null,
  });

  if (sig === lastSig.controls) return;
  lastSig.controls = sig;

  const defaultModelObj = (effectiveDefaultSlug
    ? state.models.find((m) => (m.model || m.id) === effectiveDefaultSlug)
    : null)
    || state.models.find((m) => m.isDefault)
    || state.models[0]
    || null;
  const selectedModelRecord = currentModel === 'default'
    ? defaultModelObj
    : (state.models.find((m) => (m.model || m.id) === currentModel) || defaultModelObj);

  const defaultModelDisplay = defaultModelObj?.displayName || defaultModelObj?.model || effectiveDefaultSlug || 'CLI 默认';
  const cfgModelRaw = state.cliSettings?.config?.model || '';
  const modelItems = [
    {
      value: 'default',
      label: `默认 (${defaultModelDisplay})`,
      desc: cfgModelRaw
        ? `跟随 Codex CLI 配置 · ${cfgModelRaw}`
        : (defaultModelObj ? `系统默认 · ${defaultModelObj.model}` : '跟随 ~/.codex 默认配置'),
    },
    ...state.models.map((m) => {
      const val = m.model || m.id;
      return {
        value: val,
        label: m.displayName || val,
        desc: m.displayName && m.displayName !== val ? val : (m.description || ''),
      };
    }),
  ];
  const modelTriggerLabel = currentModel === 'default'
    ? `默认 · ${defaultModelDisplay}`
    : (selectedModelRecord?.displayName || currentModel);

  const defaultEffDisplay = effectiveDefaultEffort || 'auto';
  const effortItems = [
    {
      value: '',
      label: `默认 (${defaultEffDisplay})`,
      desc: state.cliSettings?.config?.modelReasoningEffort
        ? `跟随 Codex CLI 配置 (model_reasoning_effort = ${defaultEffDisplay})`
        : '使用所选模型的默认推理强度',
    },
    ...effortOptions.map((opt) => ({
      value: opt.effort,
      label: formatEffortLabel(opt.effort),
      desc: opt.description || '',
      title: opt.description || formatEffortLabel(opt.effort),
    })),
  ];
  if (currentEffort && !effortOptions.some((o) => o.effort === currentEffort)) {
    effortItems.push({
      value: currentEffort,
      label: formatEffortLabel(currentEffort),
      desc: '当前会话自定义值',
    });
  }
  const effortTriggerLabel = currentEffort
    ? formatEffortLabel(currentEffort).replace(/\s*\([^)]+\)/, '')
    : `推理 · ${defaultEffDisplay}`;

  // Dynamic Service Tier control: one-click Fast pill when single tier, dropdown when multiple
  let serviceTierCtrlHtml = '';
  if (serviceTiers.length === 1) {
    const tier = serviceTiers[0];
    const isFastActive = currentServiceTier === tier.id || (!currentServiceTier && effectiveDefaultTier === tier.id);
    const tierName = tier.name || 'Fast';
    const fastTitle = tier.description
      ? `${tierName} — ${tier.description}（点击一键切换）`
      : `${tierName} 加速档位（点击一键切换）`;
    serviceTierCtrlHtml = `
      <button
        type="button"
        class="pill-toggle-btn pill-fast-btn ${isFastActive ? 'is-active' : ''}"
        data-action="toggle-fast-tier"
        data-tier-id="${escapeHtml(tier.id)}"
        aria-pressed="${isFastActive ? 'true' : 'false'}"
        title="${escapeHtml(fastTitle)}"
      >
        ${ICONS.bolt}
        <span>${escapeHtml(tierName)}</span>
      </button>
    `;
  } else if (serviceTiers.length > 1) {
    const tierById = new Map(serviceTiers.map((t) => [t.id, t]));
    const defaultTierLabel = effectiveDefaultTier
      ? (tierById.get(effectiveDefaultTier)?.name || effectiveDefaultTier)
      : '标准';
    const tierItems = [
      {
        value: '',
        label: `默认 (${defaultTierLabel})`,
        desc: state.cliSettings?.config?.serviceTier
          ? `跟随 Codex CLI 配置 (${state.cliSettings.config.serviceTier})`
          : '使用模型默认速率档位',
      },
    ];
    if (!tierById.has('default')) {
      tierItems.push({
        value: 'default',
        label: '标准 (default)',
        desc: '标准请求速率与额度消耗',
      });
    }
    for (const tier of serviceTiers) {
      tierItems.push({
        value: tier.id,
        label: tier.name === tier.id ? tier.id : `${tier.name} (${tier.id})`,
        desc: tier.description || '',
        title: tier.description ? `${tier.name} — ${tier.description}` : tier.name,
      });
    }
    if (currentServiceTier && currentServiceTier !== 'default' && !tierById.has(currentServiceTier)) {
      tierItems.push({
        value: currentServiceTier,
        label: currentServiceTier,
        desc: '当前会话自定义速率档位',
      });
    }
    const tierTriggerLabel = currentServiceTier
      ? `速率 · ${currentServiceTier === 'default' ? '标准' : (tierById.get(currentServiceTier)?.name || currentServiceTier)}`
      : `速率 · ${defaultTierLabel}`;
    serviceTierCtrlHtml = renderPopoverDropdown({
      id: 'serviceTier',
      label: tierTriggerLabel,
      title: '切换模型速率档位 (service_tier)',
      items: tierItems,
      selectedValue: currentServiceTier,
      isOpen: state.openDropdown === 'serviceTier',
    });
  }

  // Merged Permission & Approvals Reviewer popover
  const permObj = PERMISSION_MODES.find((p) => p.value === currentPermission) || PERMISSION_MODES[0];
  const permissionItems = PERMISSION_MODES.map((pm) => {
    const status = getPermissionProfileStatus(state, pm.value);
    const disallowed = !status.allowed;
    return {
      value: pm.value,
      label: disallowed ? `${pm.label}（策略禁用）` : pm.label,
      desc: disallowed
        ? (status.description || '当前 Codex CLI 策略禁止使用该权限档案')
        : (status.description || pm.desc || ''),
      disabled: disallowed,
    };
  });

  const permissionSections = [
    {
      title: '执行权限',
      dropdown: 'permission',
      selectedValue: currentPermission,
      items: permissionItems,
    },
  ];
  let permTriggerLabel = permObj.shortLabel || permObj.label;
  let permTriggerTitle = permObj.desc || permObj.label;

  if (codexMode === 'app-server') {
    const reviewerLabels = {
      user: '手动审批',
      auto_review: '自动审查',
      guardian_subagent: '守护代理',
    };
    const reviewerSuffixes = {
      auto_review: '自动',
      guardian_subagent: '守护',
    };
    const effectiveActiveReviewer = currentReviewer || effectiveDefaultReviewer || 'user';
    const reviewerItems = [
      {
        value: '',
        label: `默认 (${effectiveDefaultReviewer || 'user'})`,
        desc: effectiveDefaultReviewer
          ? `跟随 Codex CLI 配置 (${effectiveDefaultReviewer})`
          : '跟随 Codex CLI 默认审批审查方式',
      },
      { value: 'user', label: '手动审批 (user)', desc: '命令与文件变更由你亲自确认' },
      { value: 'auto_review', label: '自动审查 (auto_review)', desc: '由 Codex 自动评估风险并放行安全操作' },
      { value: 'guardian_subagent', label: '守护代理 (guardian_subagent)', desc: '由独立审查子代理判断审批请求' },
    ];
    if (currentReviewer && !reviewerLabels[currentReviewer]) {
      reviewerItems.push({ value: currentReviewer, label: currentReviewer, desc: '当前会话自定义值' });
    }
    permissionSections.push({
      title: '审批审查方式',
      dropdown: 'approvalsReviewer',
      selectedValue: currentReviewer,
      items: reviewerItems,
    });
    const suffix = reviewerSuffixes[effectiveActiveReviewer] || '';
    if (suffix) {
      permTriggerLabel = `${permTriggerLabel} · ${suffix}`;
    }
    permTriggerTitle = `${permObj.label}（${permObj.desc || ''}）· 审批审查：${reviewerLabels[effectiveActiveReviewer] || effectiveActiveReviewer}`;
  }

  els.composerControls.innerHTML = `
    <button type="button" class="pill-toggle-btn" data-action="pick-attachments" title="导入本地文件或图片到对话（也可直接粘贴截图、拖入文件或输入 @ 引用）">
      ${ICONS.paperclip}
      <span>文件</span>
    </button>
    ${renderPopoverDropdown({
      id: 'model',
      label: modelTriggerLabel,
      title: `当前模型: ${modelTriggerLabel}`,
      items: modelItems,
      selectedValue: currentModel,
      isOpen: state.openDropdown === 'model',
    })}
    ${renderPopoverDropdown({
      id: 'effort',
      label: effortTriggerLabel,
      title: '切换推理深度',
      items: effortItems,
      selectedValue: currentEffort,
      isOpen: state.openDropdown === 'effort',
    })}
    ${serviceTierCtrlHtml}
    ${renderPopoverDropdown({
      id: 'permission',
      label: permTriggerLabel,
      title: permTriggerTitle,
      sections: permissionSections,
      selectedValue: currentPermission,
      isOpen: state.openDropdown === 'permission',
      align: 'right',
    })}
  `;
}

function renderComposerQueueTray(state) {
  if (!els?.composerQueueTray) return;
  const thread = getActiveThread(state);
  const queue = thread && Array.isArray(state.queues?.[thread.id]) ? state.queues[thread.id] : [];
  const sig = JSON.stringify({
    threadId: thread?.id || '',
    items: queue.map((q) => [q.id, q.prompt, Array.isArray(q.attachments) ? q.attachments.length : 0]),
  });
  if (sig === lastSig.queueTray) return;
  lastSig.queueTray = sig;

  if (queue.length === 0) {
    els.composerQueueTray.classList.add('hidden');
    els.composerQueueTray.innerHTML = '';
    return;
  }

  els.composerQueueTray.classList.remove('hidden');
  els.composerQueueTray.innerHTML = `
    <div class="queue-tray-head">
      <span class="queue-tray-title">待执行队列 (${queue.length})</span>
      <span class="queue-tray-hint">当前轮完成后自动发送</span>
    </div>
    <div class="queue-tray-list">
      ${queue.map((item, idx) => {
        const preview = String(item.prompt || '').replace(/\s+/g, ' ').trim() || '(仅附件)';
        const attCount = Array.isArray(item.attachments) ? item.attachments.length : 0;
        return `
          <div class="queue-item-row" data-queue-id="${escapeHtml(item.id)}">
            <span class="queue-item-idx">#${idx + 1}</span>
            <span class="queue-item-text" title="${escapeHtml(item.prompt || preview)}">${escapeHtml(preview)}</span>
            ${attCount > 0 ? `<span class="queue-item-att" title="${attCount} 个附件">${attCount} 附件</span>` : ''}
            <div class="queue-item-actions">
              <button type="button" class="queue-action-btn" data-action="edit-queued-turn" data-queue-id="${escapeHtml(item.id)}" title="放回输入框编辑">编辑</button>
              <button type="button" class="queue-action-btn is-accent" data-action="steer-queued-turn" data-queue-id="${escapeHtml(item.id)}" title="立即插话发送">插话</button>
              <button type="button" class="queue-action-btn is-danger" data-action="remove-queued-turn" data-queue-id="${escapeHtml(item.id)}" title="从队列移除">移除</button>
            </div>
          </div>
        `;
      }).join('')}
    </div>
  `;
}

function renderComposerActions(state) {
  const thread = getActiveThread(state);
  const isRunning = Boolean(thread && (thread.status === 'running' || thread.status === 'waiting_approval'));
  const pendingQuestion = thread ? getActivePendingUserInput(state) : null;
  const hasPendingQuestion = Boolean(pendingQuestion);
  const codexReady = Boolean(state.codex?.available && !state.codex?.needsLogin);
  const supportsSteer = Boolean(state.codex?.supportsSteer);
  const hasProject = state.projects.length > 0;

  const sig = JSON.stringify({ isRunning, hasPendingQuestion, codexReady, supportsSteer, hasProject });
  if (sig === lastSig.actions) return;
  lastSig.actions = sig;

  if (hasPendingQuestion) {
    els.composerInput.disabled = false;
    els.composerInput.placeholder = 'Codex 正在向你提问 — 可在上方选择选项，或直接在此输入回答按 Enter 提交...';
    els.composerActions.innerHTML = `
      <button type="button" class="btn btn-danger btn-xs composer-stop-btn" data-action="abort-turn" title="中止当前任务">${ICONS.stop}<span>中止</span></button>
      <button type="button" class="btn btn-primary btn-xs composer-send-btn" data-action="send-prompt" title="提交回答 (Enter)">${ICONS.send}<span>回答</span></button>
    `;
    return;
  }

  if (isRunning) {
    els.composerInput.disabled = false;
    els.composerInput.placeholder = supportsSteer
      ? 'Codex 运行中：Enter 插话纠偏，Alt+Enter 排入下一轮队列...'
      : 'Codex 运行中：输入后按 Alt+Enter 或点「排队」加入下一轮...';
    els.composerActions.innerHTML = `
      <button type="button" class="btn btn-danger btn-xs composer-stop-btn" data-action="abort-turn" title="中止当前任务">${ICONS.stop}<span>中止</span></button>
      <button type="button" class="btn btn-tinted btn-xs composer-queue-btn" data-action="queue-prompt" title="排入下一轮队列，当前轮完成后自动发送 (Alt+Enter)"><span>排队</span></button>
      <button type="button" class="btn btn-primary btn-xs composer-send-btn" data-action="send-prompt" ${supportsSteer ? '' : 'disabled'} title="${supportsSteer ? '立即发送纠偏指令 (Enter)' : '兼容模式不支持运行中插话'}">${ICONS.send}<span>插话</span></button>
    `;
    return;
  }

  els.composerInput.disabled = false;
  els.composerInput.placeholder = hasProject
    ? '向 Codex 发送指令（Enter 发送，Shift+Enter 换行）...'
    : '请先添加本地项目目录...';
  els.composerActions.innerHTML = `
    <button type="button" class="btn btn-primary composer-send-circle" data-action="send-prompt" ${codexReady && hasProject ? '' : 'disabled'} title="发送 (Enter)" aria-label="发送">${ICONS.send}</button>
  `;
}

function formatCompactNumber(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
  return String(num);
}

function renderGlobalStatusBar(state) {
  if (!els?.globalStatusBar) return;

  const thread = getActiveThread(state);
  const project = getActiveProject(state);
  const telemetry = getThreadTelemetry(state);
  const activeApprovals = getActivePendingApprovals(state);
  const runningThreadsCount = state.threads.filter((t) => t.status === 'running' || t.status === 'waiting_approval').length;
  const inspectedSubagentId = state.rightPanelOpen && state.rightPanelTab === 'subagent' && subagentInspector.open
    ? subagentInspector.agentThreadId
    : '';
  const subagentMenuOpen = state.openDropdown === 'statusSubagents';
  const tokenMenuOpen = state.openDropdown === 'statusTokens';
  const showFallbackActions = state.layoutMode === 'narrow' || state.sidebarCollapsed;
  const archivedCount = state.threads.filter((t) => t.archived).length;
  const branchLabel = (thread?.workspaceMode === 'worktree' && thread?.worktreeBranch)
    ? thread.worktreeBranch
    : (state.diff.threadId === thread?.id && state.diff.data?.branch)
      ? state.diff.data.branch
      : (project?.isGitRepo ? (project.defaultBranch || 'Git') : '');

  const sig = JSON.stringify({
    sseStatus: state.sseStatus,
    codex: state.codex
      ? [
          state.codex.available,
          state.codex.mode,
          state.codex.version,
          state.codex.needsLogin,
          state.codex.supportsApprovals,
          state.codex.supportsSteer,
          state.codex.binPath,
        ]
      : null,
    threadId: thread?.id || '',
    branchLabel,
    runningThreadsCount,
    pendingApprovals: activeApprovals.length,
    telemetry,
    inspectedSubagentId,
    subagentMenuOpen,
    tokenMenuOpen,
    showFallbackActions,
    archivedCount,
    isRestarting,
    notifySound: Boolean(state.notifySound),
  });

  if (sig === lastSig.globalStatusBar) return;
  lastSig.globalStatusBar = sig;

  const sseLabel = state.sseStatus === 'connected'
    ? '实时连接正常'
    : state.sseStatus === 'reconnecting' ? '正在重连' : '连接中';
  const isEngineError = state.codex && (!state.codex.available || state.codex.needsLogin);
  const sseDotCls = isEngineError
    ? 'is-fail'
    : state.sseStatus === 'connected'
      ? 'is-ok'
      : state.sseStatus === 'reconnecting' ? 'is-running' : '';

  const rawVersion = String(state.codex?.version || '').trim().replace(/^codex(?:-cli)?\s+/i, '');
  const engineLabel = !state.codex
    ? '检测中...'
    : !state.codex.available
      ? 'Codex 未就绪'
      : state.codex.needsLogin
        ? 'Codex 未登录'
        : `codex-cli ${rawVersion || 'ready'}`;
  const shortMode = !state.codex?.available || state.codex.needsLogin
    ? ''
    : state.codex.mode === 'exec-fallback'
      ? 'exec'
      : (state.codex.mode || 'app-server');
  const engineFullText = shortMode ? `${engineLabel} · ${shortMode}` : engineLabel;
  const modeDesc = state.codex?.mode === 'app-server'
    ? 'app-server (完整)'
    : state.codex?.mode === 'exec-fallback' ? 'exec 兼容模式' : '未连接';
  const capsDesc = state.codex?.available
    ? `${state.codex.supportsApprovals ? '支持审批' : '无审批'} · ${state.codex.supportsSteer ? '支持插话' : '无插话'}`
    : '';
  const engineTooltip = [
    `${sseLabel} · ${engineLabel}`,
    `模式: ${modeDesc}`,
    capsDesc,
    state.codex?.binPath ? `路径: ${state.codex.binPath}` : '',
  ].filter(Boolean).join('\n');

  const runningSubagentCount = telemetry.subagents.filter((sa) => {
    const st = String(sa.status || '').toLowerCase();
    return st === 'running' || st === 'inprogress' || st === 'in_progress' || st === 'pending';
  }).length;

  const totalTokens = telemetry.usage.totalTokens;
  const cw = telemetry.usage.contextWindow;
  const usedForCw = telemetry.usage.lastTotalTokens || totalTokens;
  const cwPct = cw > 0 ? Math.min(100, Math.round((usedForCw / cw) * 100)) : 0;
  const cwLevelCls = cwPct > 90 ? 'is-danger' : cwPct > 75 ? 'is-high' : '';
  const cacheHitRate = telemetry.usage.cacheHitRate;
  const cacheHitLabel = cacheHitRate !== null ? `${cacheHitRate.toFixed(1)}%` : '';
  const tokenBtnText = [
    cw > 0 ? `${formatCompactNumber(usedForCw)} · ${cwPct}%` : formatCompactNumber(totalTokens),
    cacheHitLabel ? `缓存 ${cacheHitLabel}` : '',
  ].filter(Boolean).join(' · ');

  const subagentPopoverHtml = subagentMenuOpen
    ? `
      <div class="popover-menu gsb-popover is-align-right" role="menu" aria-label="子代理列表">
        <div class="gsb-popover-head">
          <span>子代理 (${telemetry.subagents.length})</span>
          ${runningSubagentCount > 0 ? `<span class="gsb-popover-meta is-running">${runningSubagentCount} 运行中</span>` : ''}
        </div>
        ${telemetry.subagents.length === 0
          ? '<div class="gsb-popover-empty">当前对话暂无子代理记录</div>'
          : `<div class="dock-subagent-list">
              ${telemetry.subagents.map((sa) => {
                const st = String(sa.status || '').toLowerCase();
                const isRunning = st === 'running' || st === 'inprogress' || st === 'in_progress' || st === 'pending';
                const isFailed = st === 'failed' || st === 'error';
                const dotCls = isRunning ? 'is-running' : (isFailed ? 'is-fail' : 'is-ok');
                const statusCls = isRunning ? 'is-running' : (isFailed ? 'is-fail' : 'is-ok');
                const statusText = isRunning ? '运行中' : (isFailed ? '失败' : '完成');
                const hasId = Boolean(sa.agentThreadId);
                const isActiveInspect = hasId && inspectedSubagentId === sa.agentThreadId;
                const rowTip = [
                  sa.label,
                  [sa.model, sa.reasoningEffort].filter(Boolean).join(' · '),
                  sa.prompt || '',
                  hasId ? '点击在右侧栏查看详情' : '',
                ].filter(Boolean).join('\n');
                return `
                  <button
                    type="button"
                    class="dock-subagent-row ${hasId ? 'is-clickable' : ''} ${isActiveInspect ? 'is-active' : ''}"
                    ${hasId ? `data-action="open-subagent" data-agent-thread-id="${escapeHtml(sa.agentThreadId)}" data-agent-label="${escapeHtml(sa.label)}" data-agent-model="${escapeHtml(sa.model || '')}" data-agent-status="${isRunning ? 'running' : isFailed ? 'failed' : 'completed'}"` : 'disabled'}
                    title="${escapeHtml(rowTip)}"
                  >
                    <span class="cmd-status-dot ${dotCls}"></span>
                    <span class="dock-subagent-name">${escapeHtml(sa.label)}</span>
                    <span class="dock-subagent-status ${statusCls}">${statusText}</span>
                    ${hasId ? ICONS.chevron : ''}
                  </button>
                `;
              }).join('')}
            </div>`}
      </div>
    `
    : '';

  const tokenPopoverHtml = tokenMenuOpen
    ? `
      <div class="popover-menu gsb-popover is-align-right" role="dialog" aria-label="上下文与 Token 明细">
        <div class="gsb-popover-head">
          <span>上下文与 Token 用量</span>
          ${cw > 0 ? `<span class="gsb-popover-meta ${cwLevelCls}">${cwPct}%</span>` : ''}
        </div>
        <div class="gsb-token-grid">
          <div class="gsb-token-row"><span>总计</span><strong class="mono-stat">${formatCompactNumber(totalTokens)}</strong></div>
          <div class="gsb-token-row"><span>输入</span><strong class="mono-stat">${formatCompactNumber(telemetry.usage.inputTokens)}</strong></div>
          <div class="gsb-token-row"><span>输出</span><strong class="mono-stat">${formatCompactNumber(telemetry.usage.outputTokens)}</strong></div>
          <div class="gsb-token-row"><span>缓存</span><strong class="mono-stat">${formatCompactNumber(telemetry.usage.cachedTokens)}</strong></div>
          <div class="gsb-token-row"><span>缓存命中率</span><strong class="mono-stat${cacheHitRate !== null && cacheHitRate >= 70 ? ' is-good' : ''}">${cacheHitRate !== null ? `${cacheHitRate.toFixed(1)}%` : '—'}</strong></div>
          <div class="gsb-token-row"><span>上下文上限</span><strong class="mono-stat">${cw > 0 ? formatCompactNumber(cw) : '—'}</strong></div>
        </div>
        ${cw > 0
          ? `<div class="context-meter-track gsb-popover-track"><div class="context-meter-fill ${cwLevelCls}" style="width:${cwPct}%"></div></div>`
          : ''}
      </div>
    `
    : '';

  const metricsHtml = thread
    ? `<span class="gsb-item gsb-metrics" title="回合 ${telemetry.turnsCount} · 命令 ${telemetry.commands.total}（运行中 ${telemetry.commands.running}）· 改动 ${telemetry.filesChangedCount} · 后台 ${runningThreadsCount}">回合 ${telemetry.turnsCount} · 命令 ${telemetry.commands.total} · 改动 ${telemetry.filesChangedCount} · 后台 ${runningThreadsCount}</span>`
    : '';

  const fallbackHtml = showFallbackActions
    ? `
      <span class="gsb-sep" aria-hidden="true"></span>
      <button type="button" class="gsb-icon-btn" data-action="open-archive-modal" title="归档对话${archivedCount > 0 ? ` (${archivedCount})` : ''}" aria-label="归档">${ICONS.archive}</button>
      <button type="button" class="gsb-icon-btn" data-action="open-cli-settings" title="Codex CLI 设置 (/settings)" aria-label="设置">${ICONS.settings}</button>
      <button type="button" class="gsb-icon-btn${isRestarting ? ' is-restarting' : ''}" data-action="restart-app" ${isRestarting ? 'disabled' : ''} title="重启 Codex Deck 并热加载" aria-label="重启">${ICONS.refresh}</button>
    `
    : '';

  els.globalStatusBar.innerHTML = `
    <div class="gsb-left">
      <span class="gsb-item gsb-engine" title="${escapeHtml(engineTooltip)}">
        <span class="cmd-status-dot ${sseDotCls}"></span>
        <span>${escapeHtml(engineFullText)}</span>
      </span>
      ${branchLabel
        ? `<span class="gsb-item gsb-branch" title="当前分支: ${escapeHtml(branchLabel)}">${ICONS.branch}<span>${escapeHtml(branchLabel)}</span></span>`
        : ''}
      ${metricsHtml}
      ${activeApprovals.length > 0
        ? `<span class="gsb-item gsb-warn">需审批 ${activeApprovals.length}</span>`
        : ''}
    </div>
    <div class="gsb-right">
      <div class="gsb-popover-wrap${subagentMenuOpen ? ' is-open' : ''}">
        <button type="button" class="gsb-item gsb-btn${runningSubagentCount > 0 ? ' is-running' : ''}${subagentMenuOpen ? ' is-active' : ''}" data-action="toggle-dropdown" data-dropdown="statusSubagents" aria-haspopup="menu" aria-expanded="${subagentMenuOpen ? 'true' : 'false'}" title="查看当前对话子代理">${ICONS.agents}<span>子代理 ${telemetry.subagents.length}</span></button>
        ${subagentPopoverHtml}
      </div>
      <div class="gsb-popover-wrap${tokenMenuOpen ? ' is-open' : ''}">
        <button type="button" class="gsb-item gsb-btn${tokenMenuOpen ? ' is-active' : ''}" data-action="toggle-dropdown" data-dropdown="statusTokens" aria-haspopup="dialog" aria-expanded="${tokenMenuOpen ? 'true' : 'false'}" title="查看 Token 与上下文明细">
          ${cw > 0 ? `<span class="gsb-ctx-bar"><span class="gsb-ctx-fill ${cwLevelCls}" style="width:${cwPct}%"></span></span>` : ''}
          <span class="mono-stat">${escapeHtml(tokenBtnText)}</span>
        </button>
        ${tokenPopoverHtml}
      </div>
      <button type="button" class="gsb-item gsb-btn gsb-sound-btn${state.notifySound ? '' : ' is-muted'}" data-action="toggle-notify-sound" aria-pressed="${state.notifySound ? 'true' : 'false'}" title="长任务与后台完成提醒：${state.notifySound ? '已开启' : '已静音'}">${state.notifySound ? ICONS.bell : ICONS.bellOff}</button>
      ${fallbackHtml}
    </div>
  `;
}

function renderSideChatMessagesHtml(sideChat, state = null) {
  const turns = Array.isArray(sideChat?.turns) ? sideChat.turns : [];
  if (turns.length === 0) {
    return `
      <div class="side-chat-empty">
        <div class="side-chat-empty-title">侧边聊天（/btw）</div>
        <div class="side-chat-empty-desc">基于当前主对话上下文临时分叉（ephemeral），可随时穿插提问、解释代码或对比方案，<strong>不会污染主对话历史</strong>，且支持与主任务并行运行。</div>
      </div>
    `;
  }
  return turns.map((turn) => {
    const isRunning = turn.status === 'running';
    const blocks = groupTurnEvents(turn.events || [], [], `side:${turn.id}`, isRunning);
    const bodyHtml = renderTurnBlocksWithProcessTraces(blocks, (b) => {
      if (b.kind === 'text') return `<div class="event-markdown side-chat-md">${renderMarkdown(b.text)}</div>`;
      if (b.kind === 'thinking') return renderThinkingInlineHtml(b);
      return '';
    }, {
      tracePrefix: `side:${turn.id}`,
      isTurnActive: isRunning,
      state,
    });
    return `
      <div class="side-turn">
        ${turn.prompt ? `<div class="side-user-msg">${escapeHtml(turn.prompt)}</div>` : ''}
        <div class="side-assistant-msg">
          ${bodyHtml || (isRunning ? '<div class="activity-waiting"><span class="cmd-status-dot is-running"></span><span>正在思考回复...</span></div>' : '')}
          ${turn.error ? `<div class="inline-alert inline-alert-error">${escapeHtml(turn.error)}</div>` : ''}
        </div>
      </div>
    `;
  }).join('');
}

function renderSubagentDetailHtml(state) {
  const ins = subagentInspector;
  const data = ins.data;
  const title = ins.label || data?.name || data?.agentNickname || ins.agentThreadId.slice(0, 12);
  const nickname = data?.agentNickname ? ` (${data.agentNickname})` : '';
  const modelText = data?.model || ins.model || '';
  const turns = Array.isArray(data?.turns) ? data.turns : [];

  let bodyHtml = '';
  if (ins.loading && !data) {
    bodyHtml = '<div class="activity-waiting"><span class="cmd-status-dot is-running"></span><span>正在读取子代理执行记录...</span></div>';
  } else if (ins.error) {
    bodyHtml = `
      <div class="inline-alert inline-alert-error">${escapeHtml(ins.error)}</div>
      <button type="button" class="btn btn-xs" data-action="refresh-subagent">重试读取</button>
    `;
  } else if (turns.length === 0) {
    bodyHtml = '<div class="inspector-empty"><span>该子代理暂无已记录的回合输出</span><span class="inspector-empty-sub">如果子代理刚启动，可点击右上角刷新按钮查看最新进度。</span></div>';
  } else {
    bodyHtml = turns.map((turn, idx) => {
      const isRunning = turn.status === 'running';
      const rawBlocks = groupTurnEvents(turn.events || [], [], `sub:${ins.agentThreadId}:${turn.id}`, isRunning);
      const { displayBlocks } = collapseTurnBlocks(rawBlocks, `sub:${turn.id}`, isRunning);
      const totalGroups = displayBlocks.filter((b) => b.kind === 'activity_group').length;
      const renderedBlocks = renderTurnBlocksWithProcessTraces(displayBlocks, (b) => {
        if (b.kind === 'text') return `<div class="event-markdown side-chat-md">${renderMarkdown(b.text)}</div>`;
        if (b.kind === 'thinking') return renderThinkingInlineHtml(b);
        if (b.kind === 'activity_group') return renderActivityGroupHtml(b, state, turn, totalGroups);
        return '';
      }, {
        tracePrefix: `sub:${ins.agentThreadId}:${turn.id}`,
        isTurnActive: isRunning,
        state,
      });
      const dur = formatWorkDuration(turn.durationMs || (turn.finishedAt && turn.startedAt ? turn.finishedAt - turn.startedAt : 0));
      return `
        <div class="subagent-turn-card">
          <div class="subagent-turn-meta">
            <span>回合 #${idx + 1}</span>
            ${dur ? `<span>· ${escapeHtml(dur)}</span>` : ''}
            ${turn.status === 'failed' ? '<span class="badge badge-error">失败</span>' : ''}
            ${turn.status === 'running' ? '<span class="badge badge-worktree">运行中</span>' : ''}
          </div>
          ${turn.prompt ? `<div class="subagent-turn-prompt">${escapeHtml(turn.prompt)}</div>` : ''}
          <div class="subagent-turn-stream">
            ${renderedBlocks || (turn.error ? '' : '<div class="inspector-empty-sub">（无文本输出）</div>')}
          </div>
          ${turn.error ? `<div class="inline-alert inline-alert-error">${escapeHtml(turn.error)}</div>` : ''}
        </div>
      `;
    }).join('');
  }

  return `
    <div class="subagent-detail-view">
      <div class="subagent-detail-header">
        <div class="subagent-detail-title">${escapeHtml(title)}${escapeHtml(nickname)}</div>
        <div class="subagent-detail-meta">
          ${modelText ? `<span class="mono-stat">${escapeHtml(modelText)}</span>` : ''}
          ${data?.agentRole ? `<span class="badge badge-neutral">${escapeHtml(data.agentRole)}</span>` : ''}
          <span class="mono-stat">${escapeHtml(ins.agentThreadId.slice(0, 12))}…</span>
        </div>
      </div>
      <div class="subagent-detail-turns">${bodyHtml}</div>
    </div>
  `;
}

function resolveSideChatDisplayConfig(state, sideChat, mainThread) {
  const mainModelSlug = mainThread?.model || state.draft.model || 'default';
  const effectiveDefaultSlug = getEffectiveDefaultModelSlug(state);
  const mainModelLookup = mainModelSlug === 'default' ? effectiveDefaultSlug : mainModelSlug;
  const mainModelObj = state.models.find((m) => (m.model || m.id) === mainModelLookup)
    || state.models.find((m) => m.isDefault)
    || null;
  const mainModelDisplay = mainModelObj?.displayName || mainModelObj?.model || (mainModelSlug === 'default' ? (effectiveDefaultSlug || 'CLI 默认') : mainModelSlug);

  const sideModelObj = sideChat?.model
    ? state.models.find((m) => (m.model || m.id) === sideChat.model)
    : null;
  const effectiveSideModel = sideChat?.model || mainModelSlug;
  const effectiveModelDisplay = sideChat?.model
    ? (sideModelObj?.displayName || sideChat.model)
    : mainModelDisplay;

  const rawMainEffort = mainThread?.reasoningEffort || state.draft.reasoningEffort || getEffectiveDefaultReasoningEffort(state, effectiveSideModel) || '';
  const effectiveMainEffort = rawMainEffort === 'persistent' ? 'medium' : rawMainEffort;
  const selectedEffort = (sideChat?.reasoningEffort && sideChat.reasoningEffort !== 'persistent')
    ? sideChat.reasoningEffort
    : '';
  const effectiveEffortDisplay = selectedEffort || effectiveMainEffort || '默认';

  return {
    mainModelDisplay,
    effectiveSideModel,
    effectiveModelDisplay,
    effectiveMainEffort,
    selectedEffort,
    effectiveEffortDisplay,
  };
}

function renderSideChatTabsBarHtml(group, activeSideChat, state, mainThread) {
  const sessions = Array.isArray(group?.sessions) ? group.sessions : [];
  const showClose = sessions.length > 1;
  const tabsHtml = sessions.map((s, idx) => {
    const isActive = s.id === activeSideChat.id;
    const isRunning = s.status === 'running';
    const titleText = s.title || `侧边 ${idx + 1}`;
    const cfg = resolveSideChatDisplayConfig(state, s, mainThread);
    const modelNote = s.model ? cfg.effectiveModelDisplay : `跟随主对话 (${cfg.mainModelDisplay})`;
    const effortNote = cfg.selectedEffort ? cfg.selectedEffort : `跟随主对话 (${cfg.effectiveMainEffort || '默认'})`;
    const tooltip = `${titleText}\n模型：${modelNote}\n推理：${effortNote}`;
    return `
      <div class="side-chat-tab ${isActive ? 'is-active' : ''}">
        <button
          type="button"
          class="side-chat-tab-btn"
          data-action="select-side-chat"
          data-side-chat-id="${escapeHtml(s.id)}"
          role="tab"
          aria-selected="${isActive ? 'true' : 'false'}"
          title="${escapeHtml(tooltip)}"
        >
          ${isRunning ? '<span class="cmd-status-dot is-running"></span>' : ''}
          <span class="side-chat-tab-title">${escapeHtml(titleText)}</span>
        </button>
        ${showClose
          ? `<button type="button" class="side-chat-tab-close" data-action="delete-side-chat" data-side-chat-id="${escapeHtml(s.id)}" title="关闭此侧边聊天" aria-label="关闭此侧边聊天">×</button>`
          : ''}
      </div>
    `;
  }).join('');

  return `
    <div class="side-chat-tabs-scroll" role="tablist" aria-label="侧边聊天会话">${tabsHtml}</div>
    <button type="button" class="side-chat-new-btn" data-action="create-side-chat" title="新建独立侧边聊天（可与主对话和其他侧边聊天并行运行）">${ICONS.plus}<span>新建</span></button>
  `;
}

function renderSideChatControlsHtml(state, activeSideChat, mainThread) {
  const cfg = resolveSideChatDisplayConfig(state, activeSideChat, mainThread);
  const modelItems = [
    {
      value: '',
      label: `跟随主对话 (${cfg.mainModelDisplay})`,
      desc: '默认跟随主对话当前使用的模型',
    },
    ...state.models.map((m) => {
      const val = m.model || m.id;
      return {
        value: val,
        label: m.displayName || val,
        desc: m.displayName && m.displayName !== val ? val : (m.description || ''),
      };
    }),
  ];
  const sideModelLabel = activeSideChat.model ? cfg.effectiveModelDisplay : '模型 · 跟随主对话';

  const effortOptions = getReasoningEffortOptionsForModel(state, cfg.effectiveSideModel)
    .filter((opt) => opt.effort !== 'persistent');
  const effortItems = [
    {
      value: '',
      label: `跟随主对话 (${cfg.effectiveMainEffort || '默认'})`,
      desc: '自动排除侧边聊天不支持的 persistent',
    },
    ...effortOptions.map((opt) => ({
      value: opt.effort,
      label: formatEffortLabel(opt.effort),
      desc: opt.description || '',
      title: opt.description || formatEffortLabel(opt.effort),
    })),
  ];
  if (cfg.selectedEffort && !effortOptions.some((o) => o.effort === cfg.selectedEffort)) {
    effortItems.push({
      value: cfg.selectedEffort,
      label: formatEffortLabel(cfg.selectedEffort),
      desc: '当前侧边聊天自定义值',
    });
  }
  const sideEffortLabel = cfg.selectedEffort
    ? formatEffortLabel(cfg.selectedEffort).replace(/\s*\([^)]+\)/, '')
    : `推理 · ${cfg.effectiveMainEffort || '默认'}`;

  return `
    ${renderPopoverDropdown({
      id: 'sideModel',
      label: sideModelLabel,
      title: `侧边聊天模型：${activeSideChat.model ? cfg.effectiveModelDisplay : `跟随主对话 (${cfg.mainModelDisplay})`}`,
      items: modelItems,
      selectedValue: activeSideChat.model || '',
      isOpen: state.openDropdown === 'sideModel',
      align: 'left',
    })}
    ${renderPopoverDropdown({
      id: 'sideEffort',
      label: sideEffortLabel,
      title: `侧边聊天推理强度：${cfg.effectiveEffortDisplay}`,
      items: effortItems,
      selectedValue: cfg.selectedEffort,
      isOpen: state.openDropdown === 'sideEffort',
      align: 'left',
    })}
  `;
}

function renderSideChatCtxText(activeSideChat, mainThread, state) {
  const cfg = resolveSideChatDisplayConfig(state, activeSideChat, mainThread);
  const base = (activeSideChat.forkedFromProviderThreadId || mainThread?.providerThreadId)
    ? '已继承主对话上下文'
    : '独立临时会话';
  const overrides = [];
  if (activeSideChat.model) overrides.push(cfg.effectiveModelDisplay);
  if (cfg.selectedEffort) overrides.push(cfg.selectedEffort);
  return overrides.length > 0
    ? `${base} · ${overrides.join(' / ')}`
    : `${base} · 不污染主对话`;
}

function renderFilePreviewHtml(state) {
  const fp = state.filePreview || createEmptyFilePreview();
  if (fp.loading) {
    return `
      <div class="file-preview-shell">
        <div class="file-preview-bar">
          <div class="file-preview-meta">
            <span class="file-preview-name">正在读取源码...</span>
            <span class="file-preview-path" title="${escapeHtml(fp.requestedPath || '')}">${escapeHtml(fp.requestedPath || '')}</span>
          </div>
          <div class="file-preview-actions">
            <button type="button" class="diff-tool-btn" data-action="close-file-preview">关闭预览</button>
          </div>
        </div>
        <div class="drawer-empty">正在加载文件内容...</div>
      </div>
    `;
  }

  if (fp.error) {
    return `
      <div class="file-preview-shell">
        <div class="file-preview-bar">
          <div class="file-preview-meta">
            <span class="file-preview-name">预览失败</span>
            <span class="file-preview-path" title="${escapeHtml(fp.requestedPath || '')}">${escapeHtml(fp.requestedPath || '')}</span>
          </div>
          <div class="file-preview-actions">
            <button type="button" class="diff-tool-btn" data-action="close-file-preview">关闭预览</button>
          </div>
        </div>
        <div class="inline-alert inline-alert-error" style="margin:12px">${escapeHtml(fp.error)}</div>
      </div>
    `;
  }

  const data = fp.data;
  if (!data) {
    return '<div class="drawer-empty">点击对话中的文件路径或 Diff「预览」按钮以查看只读源码。</div>';
  }

  const displayName = data.name || (String(data.path || '').split(/[\\/]/).pop()) || '源码';
  const displayPath = data.relativePath || data.path || fp.requestedPath || '';
  const lang = data.language || '';
  const rawContent = String(data.content ?? '');
  const rawLines = rawContent.split('\n');
  const hlLines = highlightCodeLines(rawContent, lang);
  const startLine = Number.isInteger(fp.line) && fp.line > 0
    ? fp.line
    : (Number.isInteger(data.line) && data.line > 0 ? data.line : 0);
  const endLine = Number.isInteger(fp.endLine) && fp.endLine >= startLine
    ? fp.endLine
    : (Number.isInteger(data.endLine) && data.endLine >= startLine ? data.endLine : startLine);
  const canHostOpen = typeof global.sidecar?.openFile === 'function' && Boolean(data.path);
  const totalLinesLabel = Number(data.totalLines || rawLines.length);

  const rowsHtml = rawLines.map((_raw, idx) => {
    const lineNo = idx + 1;
    const isHl = startLine > 0 && lineNo >= startLine && lineNo <= endLine;
    return `<div class="fp-row${isHl ? ' is-highlighted' : ''}" data-fp-line="${lineNo}"><span class="fp-ln">${lineNo}</span><span class="fp-code">${hlLines[idx] ?? ''}</span></div>`;
  }).join('');

  return `
    <div class="file-preview-shell">
      <div class="file-preview-bar">
        <div class="file-preview-meta">
          <div class="file-preview-title-row">
            <span class="file-preview-name">${escapeHtml(displayName)}</span>
            ${lang ? `<span class="badge badge-neutral">${escapeHtml(lang)}</span>` : ''}
            <span class="file-preview-lines">${totalLinesLabel} 行</span>
            ${startLine > 0 ? `<span class="badge badge-neutral">L${startLine}${endLine > startLine ? `-${endLine}` : ''}</span>` : ''}
            ${data.truncated ? '<span class="badge badge-warn">已截断</span>' : ''}
          </div>
          <div class="file-preview-path" title="${escapeHtml(data.path || displayPath)}">${escapeHtml(displayPath)}</div>
        </div>
        <div class="file-preview-actions">
          ${canHostOpen ? '<button type="button" class="diff-tool-btn" data-action="preview-open-host" title="在 Antigravity 编辑器中打开">在宿主打开</button>' : ''}
          <button type="button" class="diff-tool-btn" data-action="preview-copy-path" title="复制文件路径">复制路径</button>
          <button type="button" class="diff-tool-btn" data-action="preview-copy-code" title="复制源码内容">复制源码</button>
          <button type="button" class="diff-tool-btn" data-action="close-file-preview" title="关闭源码预览">关闭预览</button>
        </div>
      </div>
      <div class="file-preview-code" role="region" aria-label="${escapeHtml(displayName)} 只读源码">${rowsHtml}</div>
    </div>
  `;
}

function renderDiffDrawer(state) {
  const thread = getActiveThread(state);
  const shouldShow = Boolean(state.rightPanelOpen);
  els.diffDrawer.classList.toggle('hidden', !shouldShow);
  els.rightResizer?.classList.toggle('hidden', !shouldShow || state.layoutMode === 'narrow');
  els.diffDrawer.classList.toggle('is-diff-wide', shouldShow);
  applyRightPanelWidth(state);
  applyLeftSidebarWidth(state);

  if (!shouldShow) {
    lastSig.diff = 'hidden';
    lastSideChatTabsSig = '';
    lastSideChatControlsSig = '';
    lastSideChatTurnsSig = '';
    lastSideChatActiveId = '';
    return;
  }

  const hasFilePreview = Boolean(state.filePreview && (state.filePreview.loading || state.filePreview.error || state.filePreview.data));
  const activeTab = state.rightPanelTab === 'diff'
    ? 'diff'
    : state.rightPanelTab === 'preview' && hasFilePreview
      ? 'preview'
      : state.rightPanelTab === 'subagent' && subagentInspector.open
        ? 'subagent'
        : 'side';
  const telemetry = getThreadTelemetry(state);
  const sideKey = getSideChatKey(state);
  const sideGroup = getActiveSideChatGroup(state);
  const sideChat = getActiveSideChat(state);
  const sideDraftKey = getSideChatDraftKey(sideKey, sideChat.id);
  const sideTabCountLabel = sideGroup.sessions.length > 1
    ? ` (${sideGroup.sessions.length})`
    : (sideChat.turns.length ? ` (${sideChat.turns.length})` : '');
  const sideTabsSig = activeTab === 'side'
    ? JSON.stringify({
        activeId: sideChat.id,
        sessions: sideGroup.sessions.map((s) => [s.id, s.title, s.status, s.model, s.reasoningEffort]),
        mainModel: thread?.model || state.draft.model || 'default',
        mainEffort: thread?.reasoningEffort || state.draft.reasoningEffort || '',
      })
    : '';
  const sideControlsSig = activeTab === 'side'
    ? JSON.stringify({
        openDropdown: (state.openDropdown === 'sideModel' || state.openDropdown === 'sideEffort') ? state.openDropdown : null,
        sideModel: sideChat.model || '',
        sideEffort: sideChat.reasoningEffort || '',
        mainModel: thread?.model || state.draft.model || 'default',
        mainEffort: thread?.reasoningEffort || state.draft.reasoningEffort || '',
        models: state.models.map((m) => [m.id, m.model, m.displayName, m.isDefault, m.defaultReasoningEffort, m.supportedReasoningEfforts, m.reasoningEffortOptions]),
        cliConfig: state.cliSettings?.config || null,
      })
    : '';
  const sideTurnsSig = activeTab === 'side'
    ? sideChat.turns.map((t) => {
        const len = Array.isArray(t.events) ? t.events.length : 0;
        const lastEv = len > 0 ? t.events[len - 1] : null;
        return `${t.id}:${t.status}:${len}:${String(lastEv?.text || '').length}:${t.error || ''}`;
      }).join('|')
    : '';
  const sig = JSON.stringify({
    activeTab,
    projectId: state.activeProjectId,
    threadId: thread?.id || null,
    providerThreadId: thread?.providerThreadId || null,
    filesChangedCount: telemetry.filesChangedCount,
    subagentInspector: activeTab === 'subagent'
      ? [subagentInspector.open, subagentInspector.agentThreadId, subagentInspector.version, prevRightPanelTab]
      : null,
    hasFilePreview,
    filePreview: activeTab === 'preview'
      ? [state.filePreview.loading, state.filePreview.error, state.filePreview.requestedPath, state.filePreview.line, state.filePreview.endLine, state.filePreview.data?.path, state.filePreview.data?.totalLines, state.filePreview.data?.truncated]
      : null,
    sideKey,
    sideActiveId: sideChat.id,
    sideStatus: sideChat.status,
    sideCount: sideChat.turns.length,
    sideSessionCount: sideGroup.sessions.length,
    sideForked: Boolean(sideChat.forkedFromProviderThreadId),
    sideTabsSig,
    sideControlsSig,
    sideTurnsSig,
    diff: activeTab === 'diff' ? state.diff : null,
  });
  if (sig === lastSig.diff) return;
  lastSig.diff = sig;

  // Incremental update when Side Chat tab is already mounted so #side-chat-input never loses focus
  if (activeTab === 'side') {
    const existingShell = els.diffDrawer.querySelector('.side-chat-shell');
    const existingTabsBar = els.diffDrawer.querySelector('#side-chat-tabs-bar');
    const existingControls = els.diffDrawer.querySelector('#side-chat-controls');
    const existingFeed = els.diffDrawer.querySelector('#side-chat-messages');
    const existingAction = els.diffDrawer.querySelector('#side-chat-action-btn');
    const existingCtx = els.diffDrawer.querySelector('#side-chat-ctx-pill');
    const existingInput = els.diffDrawer.querySelector('#side-chat-input');
    const existingSideTabBtn = els.diffDrawer.querySelector('#right-tab-side-btn');
    const existingResetSlot = els.diffDrawer.querySelector('#side-chat-reset-slot');
    if (existingShell && existingFeed && existingAction && existingInput) {
      if (existingSideTabBtn) {
        existingSideTabBtn.textContent = `侧边聊天${sideTabCountLabel}`;
      }
      if (existingResetSlot) {
        existingResetSlot.innerHTML = sideChat.turns.length > 0
          ? `<button type="button" class="mini-icon-btn" data-action="reset-side-chat" title="清空并重置当前侧边聊天上下文">${ICONS.refresh}</button>`
          : '';
      }
      if (existingTabsBar && sideTabsSig !== lastSideChatTabsSig) {
        existingTabsBar.innerHTML = renderSideChatTabsBarHtml(sideGroup, sideChat, state, thread);
        lastSideChatTabsSig = sideTabsSig;
      }
      if (existingControls && sideControlsSig !== lastSideChatControlsSig) {
        existingControls.innerHTML = renderSideChatControlsHtml(state, sideChat, thread);
        lastSideChatControlsSig = sideControlsSig;
      }
      const switchedSession = sideChat.id !== lastSideChatActiveId;
      if (switchedSession || sideTurnsSig !== lastSideChatTurnsSig) {
        const nearBottom = switchedSession || (existingFeed.scrollHeight - existingFeed.scrollTop - existingFeed.clientHeight < 64);
        existingFeed.innerHTML = renderSideChatMessagesHtml(sideChat, state);
        if (nearBottom) {
          existingFeed.scrollTop = existingFeed.scrollHeight;
        }
        lastSideChatTurnsSig = sideTurnsSig;
      }
      if (existingInput instanceof HTMLTextAreaElement && existingInput.getAttribute('data-side-chat-draft-key') !== sideDraftKey) {
        existingInput.setAttribute('data-side-chat-draft-key', sideDraftKey);
        existingInput.value = getSideChatDraft(sideKey, sideChat.id);
      }
      lastSideChatActiveId = sideChat.id;
      if (existingCtx) {
        existingCtx.textContent = renderSideChatCtxText(sideChat, thread, state);
      }
      const isSideBusy = sideChat.status === 'running';
      existingAction.setAttribute('data-action', isSideBusy ? 'abort-side-chat' : 'send-side-chat');
      existingAction.className = isSideBusy ? 'btn btn-danger btn-xs side-chat-action-btn' : 'btn btn-primary btn-xs side-chat-action-btn';
      existingAction.textContent = isSideBusy ? '中止' : '发送';
      return;
    }
  }

  lastSideChatTabsSig = sideTabsSig;
  lastSideChatControlsSig = sideControlsSig;
  lastSideChatTurnsSig = sideTurnsSig;
  lastSideChatActiveId = sideChat.id;

  const isSideBusy = sideChat.status === 'running';
  const sideBodyHtml = `
    <div class="side-chat-shell">
      <div id="side-chat-tabs-bar" class="side-chat-tabs-bar">
        ${renderSideChatTabsBarHtml(sideGroup, sideChat, state, thread)}
      </div>
      <div class="side-chat-banner">
        <span id="side-chat-ctx-pill" class="side-chat-ctx-pill">${escapeHtml(renderSideChatCtxText(sideChat, thread, state))}</span>
      </div>
      <div id="side-chat-messages" class="side-chat-messages">
        ${renderSideChatMessagesHtml(sideChat, state)}
      </div>
      <div class="side-chat-composer">
        <textarea id="side-chat-input" class="side-chat-textarea" rows="2" data-side-chat-draft-key="${escapeHtml(sideDraftKey)}" placeholder="顺便问一句（Enter 发送，Shift+Enter 换行）...">${escapeHtml(getSideChatDraft(sideKey, sideChat.id))}</textarea>
        <div class="side-chat-composer-footer">
          <div id="side-chat-controls" class="side-chat-controls">
            ${renderSideChatControlsHtml(state, sideChat, thread)}
          </div>
          <button id="side-chat-action-btn" type="button" class="btn ${isSideBusy ? 'btn-danger' : 'btn-primary'} btn-xs side-chat-action-btn" data-action="${isSideBusy ? 'abort-side-chat' : 'send-side-chat'}">${isSideBusy ? '中止' : '发送'}</button>
        </div>
      </div>
    </div>
  `;

  const headerHtml = activeTab === 'subagent'
    ? `
      <div class="diff-drawer-header">
        <div class="subagent-drawer-head">
          <button type="button" class="btn btn-ghost btn-xs" data-action="close-subagent-detail">← ${prevRightPanelTab === 'diff' ? '改动' : '侧边聊天'}</button>
          <span class="subagent-drawer-label">子代理详情</span>
        </div>
        <div class="diff-drawer-actions">
          <button type="button" class="mini-icon-btn" data-action="copy-subagent-id" data-agent-thread-id="${escapeHtml(subagentInspector.agentThreadId)}" title="复制子代理 ID / codex resume">${ICONS.copy}</button>
          <button type="button" class="mini-icon-btn" data-action="refresh-subagent" ${subagentInspector.loading ? 'disabled' : ''} title="刷新子代理详情">${ICONS.refresh}</button>
          <button type="button" class="mini-icon-btn" data-action="close-diff" title="收起右侧栏">${ICONS.close}</button>
        </div>
      </div>
    `
    : `
      <div class="diff-drawer-header">
        <div class="panel-tabs" role="tablist">
          <button id="right-tab-side-btn" type="button" role="tab" aria-selected="${activeTab === 'side' ? 'true' : 'false'}" class="panel-tab ${activeTab === 'side' ? 'is-active' : ''}" data-action="set-right-tab" data-tab="side">侧边聊天${sideTabCountLabel}</button>
          <button type="button" role="tab" aria-selected="${activeTab === 'diff' ? 'true' : 'false'}" class="panel-tab ${activeTab === 'diff' ? 'is-active' : ''}" data-action="set-right-tab" data-tab="diff">改动${telemetry.filesChangedCount ? ` (${telemetry.filesChangedCount})` : ''}</button>
          ${hasFilePreview
            ? `<button type="button" role="tab" aria-selected="${activeTab === 'preview' ? 'true' : 'false'}" class="panel-tab ${activeTab === 'preview' ? 'is-active' : ''}" data-action="set-right-tab" data-tab="preview">源码</button>`
            : ''}
        </div>
        <div class="diff-drawer-actions">
          <span id="side-chat-reset-slot">${activeTab === 'side' && sideChat.turns.length > 0
            ? `<button type="button" class="mini-icon-btn" data-action="reset-side-chat" title="清空并重置当前侧边聊天上下文">${ICONS.refresh}</button>`
            : ''}</span>
          ${activeTab === 'diff' && thread
            ? `<button type="button" class="mini-icon-btn" data-action="refresh-diff" ${state.diff.loading ? 'disabled' : ''} title="刷新 Diff">${ICONS.refresh}</button>`
            : ''}
          <button type="button" class="mini-icon-btn" data-action="close-diff" title="收起右侧栏">${ICONS.close}</button>
        </div>
      </div>
    `;

  els.diffDrawer.innerHTML = `
    ${headerHtml}
    <div class="diff-drawer-body ${activeTab === 'side' ? 'is-side-chat-body' : ''}${activeTab === 'preview' ? ' is-file-preview-body' : ''}">
      ${activeTab === 'diff'
        ? renderDiffDrawerHtml({ thread, diffState: state.diff })
        : activeTab === 'preview'
          ? renderFilePreviewHtml(state)
          : activeTab === 'subagent'
            ? renderSubagentDetailHtml(state)
            : sideBodyHtml}
    </div>
  `;
}

function isCommonCliFeature(feat) {
  if (!feat) return false;
  const stage = String(feat.stage || '').toLowerCase();
  const name = String(feat.name || '').toLowerCase();
  return Boolean(
    feat.displayName
    || stage === 'beta'
    || stage === 'experimental'
    || name === 'goals'
    || name === 'fast_mode'
    || name === 'memories',
  );
}

function getFilteredCliFeatures(state) {
  const all = Array.isArray(state.cliSettings?.experimentalFeatures)
    ? state.cliSettings.experimentalFeatures
    : [];
  const q = cliSettingsModal.search.trim().toLowerCase();
  const filter = cliSettingsModal.filter || 'common';
  return all.filter((feat) => {
    if (filter === 'common' && !isCommonCliFeature(feat)) return false;
    if (filter === 'enabled' && !feat.enabled) return false;
    if (!q) return true;
    return String(feat.name || '').toLowerCase().includes(q)
      || String(feat.displayName || '').toLowerCase().includes(q)
      || String(feat.description || '').toLowerCase().includes(q)
      || String(feat.stage || '').toLowerCase().includes(q);
  });
}

function renderCliFeatureRowsHtml(state) {
  const list = getFilteredCliFeatures(state);
  if (list.length === 0) {
    return '<div class="drawer-empty">当前筛选条件下没有匹配的特性开关</div>';
  }
  return list.map((feat) => {
    const busy = cliSettingsModal.busyFeatures.has(feat.name);
    const enabled = Boolean(feat.enabled);
    const isRemoved = feat.stage === 'removed';
    const title = feat.displayName || feat.name;
    const stageLabel = feat.stage || 'feature';
    return `
      <div class="cli-feature-row">
        <div class="cli-feature-main">
          <div class="cli-feature-head">
            <span class="cli-feature-title">${escapeHtml(title)}</span>
            ${feat.displayName ? `<code class="cli-feature-name">${escapeHtml(feat.name)}</code>` : ''}
            <span class="badge badge-neutral">${escapeHtml(stageLabel)}</span>
          </div>
          ${feat.description ? `<div class="cli-feature-desc">${escapeHtml(feat.description)}</div>` : ''}
          ${feat.announcement ? `<div class="cli-feature-note">${escapeHtml(feat.announcement)}</div>` : ''}
        </div>
        <button
          type="button"
          class="cli-switch ${enabled ? 'is-on' : ''} ${busy ? 'is-busy' : ''}"
          role="switch"
          aria-checked="${enabled ? 'true' : 'false'}"
          aria-label="切换 ${escapeHtml(feat.name)}"
          data-action="toggle-cli-feature"
          data-feature-name="${escapeHtml(feat.name)}"
          data-feature-enabled="${enabled ? '1' : '0'}"
          ${isRemoved ? 'title="该特性已被 Codex CLI 移除，无法切换"' : ''}
          ${busy || isRemoved ? 'disabled' : ''}
        >
          <span class="cli-switch-thumb"></span>
        </button>
      </div>
    `;
  }).join('');
}

function updateCliFeatureListDom(state) {
  const listEl = els.modalLayer?.querySelector('#cli-feature-list');
  if (listEl) {
    listEl.innerHTML = renderCliFeatureRowsHtml(state);
  }
}

function formatConfigValue(val) {
  if (val === null || val === undefined || val === '') return '未设置';
  if (typeof val === 'string') return val;
  if (typeof val === 'boolean' || typeof val === 'number') return String(val);
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

function renderModalLayer(state) {
  const archivedThreads = state.threads.filter((t) => t.archived);
  const archivedIdsSig = archivedThreads.map((t) => `${t.id}:${t.title}:${selectedArchiveIds.has(t.id) ? 1 : 0}`).join(',');
  const cliFeatures = Array.isArray(state.cliSettings?.experimentalFeatures)
    ? state.cliSettings.experimentalFeatures
    : [];
  const cliSig = cliSettingsModal.open
    ? JSON.stringify([
        cliSettingsModal.loading,
        cliSettingsModal.filter,
        cliSettingsModal.error,
        Array.from(cliSettingsModal.busyFeatures),
        state.cliSettings?.fetchedAt || 0,
        state.cliSettings?.config || null,
        state.cliSettings?.permissionProfiles || [],
        cliFeatures.map((f) => [f.name, Boolean(f.enabled)]),
      ])
    : '';
  const modalKey = state.addProjectModalOpen
    ? `add-proj:${state.codex?.codexHome || ''}:${folderBrowser.version}:${hostWorkspacePaths.join('|')}`
    : state.deleteThreadTarget
      ? `del-thread:${state.deleteThreadTarget.id}`
      : restartConfirmOpen
        ? 'restart-confirm'
        : revertTurnTarget
          ? `revert-turn:${revertTurnTarget.threadId}:${revertTurnTarget.turnId}:${revertTurnTarget.mode}`
          : goalModal
            ? `goal:${goalModal.threadId || 'draft'}:${goalModal.hasExisting ? 1 : 0}:${goalModal.saving ? 1 : 0}:${goalModal.error}`
            : cliSettingsModal.open
              ? `cli-settings:${cliSig}`
              : state.patchModal
                ? `patch:${state.patchModal.branch}:${state.patchModal.patch.length}`
                : archiveModalOpen
                  ? `archive:${archivedIdsSig}`
                  : infoModal
                    ? `info:${infoModal.title}:${infoModal.items.length}`
                    : 'none';

  if (modalKey === lastSig.modal) return;
  lastSig.modal = modalKey;

  if (modalKey === 'none') {
    els.modalLayer.classList.add('hidden');
    els.modalLayer.innerHTML = '';
    return;
  }

  els.modalLayer.classList.remove('hidden');

  if (state.addProjectModalOpen) {
    const prevName = els.modalLayer.querySelector('#modal-project-name')?.value || '';
    const currentPath = folderBrowser.currentPath || hostWorkspacePaths[0] || getQuickFillExamplePath(state);
    const workspaceSection = hostWorkspacePaths.length > 0
      ? `
        <div class="quick-fill-row">
          <span>当前工作区：</span>
          ${hostWorkspacePaths.map((wp) => `
            <button type="button" class="chip-btn chip-btn-accent" data-action="add-workspace-direct" data-path="${escapeHtml(wp)}">+ ${escapeHtml(wp)}</button>
          `).join('')}
        </div>
      `
      : '';
    const shortcutsHtml = folderBrowser.shortcuts.length > 0
      ? `
        <div class="folder-shortcuts">
          ${folderBrowser.shortcuts.map((s) => `
            <button type="button" class="chip-btn${s.path === folderBrowser.currentPath ? ' is-active' : ''}" data-action="browse-dir" data-path="${escapeHtml(s.path)}">${escapeHtml(s.label)}</button>
          `).join('')}
        </div>
      `
      : '';

    let listHtml = '';
    if (folderBrowser.loading) {
      listHtml = '<div class="folder-browser-empty">正在读取目录...</div>';
    } else if (folderBrowser.directories.length === 0) {
      listHtml = '<div class="folder-browser-empty">当前目录下没有子文件夹，可直接点击下方「添加当前目录」</div>';
    } else {
      listHtml = folderBrowser.directories.map((dir) => `
        <div class="folder-row">
          <button type="button" class="folder-row-open" data-action="browse-dir" data-path="${escapeHtml(dir.path)}" title="进入 ${escapeHtml(dir.path)}">
            <span class="folder-icon" aria-hidden="true">▸</span>
            <span class="folder-name">${escapeHtml(dir.name)}</span>
            ${dir.isGitRepo ? '<span class="badge badge-ok">Git</span>' : ''}
          </button>
          <button type="button" class="btn btn-xs folder-row-pick" data-action="select-folder-direct" data-path="${escapeHtml(dir.path)}" title="直接添加此目录">选择</button>
        </div>
      `).join('');
    }

    els.modalLayer.innerHTML = `
      <div class="modal-card is-folder-picker" role="dialog" aria-modal="true" aria-label="选择本地项目文件夹">
        <div class="modal-header">
          <h3>选择本地项目</h3>
          <button type="button" class="btn btn-ghost btn-xs" data-action="close-modal">×</button>
        </div>

        <div class="folder-picker-bar">
          <button type="button" class="btn btn-primary btn-xs" data-action="pick-native-dir" data-target="modal" ${folderBrowser.picking ? 'disabled' : ''}>
            ${folderBrowser.picking ? '正在等待系统资源管理器...' : '打开系统资源管理器选择文件夹'}
          </button>
          <label class="worktree-toggle" style="margin-left:auto;">
            <input id="browser-show-hidden" type="checkbox" data-action="toggle-browser-hidden" ${folderBrowser.showHidden ? 'checked' : ''}>
            <span>显示隐藏目录</span>
          </label>
        </div>

        ${workspaceSection}
        ${shortcutsHtml}

        <div class="folder-browser">
          <div class="folder-browser-toolbar">
            <button type="button" class="btn btn-xs" data-action="browse-dir" data-path="${escapeHtml(folderBrowser.parentPath || '')}" ${folderBrowser.parentPath ? '' : 'disabled'}>↑ 上级</button>
            <div class="folder-browser-cwd" title="${escapeHtml(folderBrowser.currentPath || '')}">
              <span>${escapeHtml(folderBrowser.currentPath || '未加载')}</span>
              ${folderBrowser.isGitRepo ? '<span class="badge badge-ok">Git</span>' : ''}
            </div>
          </div>
          ${folderBrowser.error ? `<div class="inline-alert inline-alert-error" style="margin:6px 8px 0;">${escapeHtml(folderBrowser.error)}</div>` : ''}
          <div class="folder-browser-list">${listHtml}</div>
        </div>

        <form id="modal-add-project-form" style="display:flex;flex-direction:column;gap:8px;">
          <div class="form-field">
            <label for="modal-project-path">已选目录路径（也可直接粘贴后回车跳转/添加）</label>
            <div class="path-input-row">
              <input id="modal-project-path" type="text" class="text-input" value="${escapeHtml(currentPath)}" placeholder="/path/to/your/repo" autocomplete="off">
              <button type="button" class="btn btn-xs" data-action="browse-from-input">定位</button>
            </div>
          </div>
          <div class="form-field">
            <label for="modal-project-name">项目显示名称（可选）</label>
            <input id="modal-project-name" type="text" class="text-input" value="${escapeHtml(prevName)}" placeholder="留空自动使用目录名" autocomplete="off">
          </div>
          <div id="modal-project-error" class="inline-alert inline-alert-error hidden"></div>
          <div class="modal-footer">
            <button type="button" class="btn btn-xs" data-action="close-modal">取消</button>
            <button id="modal-project-submit" type="submit" class="btn btn-primary btn-xs">添加当前目录</button>
          </div>
        </form>
      </div>
    `;
    return;
  }

  if (state.deleteThreadTarget) {
    const target = state.deleteThreadTarget;
    const hasWorktree = target.workspaceMode === 'worktree' && Boolean(target.worktreeBranch);
    els.modalLayer.innerHTML = `
      <div class="modal-card" role="dialog" aria-modal="true" aria-label="删除对话确认">
        <div class="modal-header">
          <h3>删除对话</h3>
          <button type="button" class="btn btn-ghost btn-xs" data-action="close-modal">×</button>
        </div>
        <p class="onboarding-sub">确定要删除对话「<strong>${escapeHtml(target.title || '新对话')}</strong>」吗？该操作不可撤销。</p>
        ${hasWorktree
          ? `<label class="worktree-toggle"><input id="delete-remove-worktree" type="checkbox" checked><span>同时移除关联 Git Worktree 与分支 (${escapeHtml(target.worktreeBranch)})</span></label>`
          : ''}
        <div class="modal-footer">
          <button type="button" class="btn btn-xs" data-action="close-modal">取消</button>
          <button type="button" class="btn btn-danger btn-xs" data-action="confirm-delete-thread" data-thread-id="${escapeHtml(target.id)}">确认删除</button>
        </div>
      </div>
    `;
    return;
  }

  if (restartConfirmOpen) {
    els.modalLayer.innerHTML = `
      <div class="modal-card" role="dialog" aria-modal="true" aria-label="确认重启 Codex Deck">
        <div class="modal-header">
          <h3>确认重启 Codex Deck</h3>
          <button type="button" class="btn btn-ghost btn-xs" data-action="close-modal">×</button>
        </div>
        <p class="onboarding-sub">当前有正在运行或等待审批的对话，重启后台服务会中断进行中的任务。确定立即重启并重新加载最新界面吗？</p>
        <div class="modal-footer">
          <button type="button" class="btn btn-xs" data-action="close-modal">取消</button>
          <button type="button" class="btn btn-danger btn-xs" data-action="confirm-restart-plugin">立即重启</button>
        </div>
      </div>
    `;
    return;
  }

  if (revertTurnTarget) {
    const rt = revertTurnTarget;
    const isEditMode = rt.mode === 'edit';
    const preview = rt.prompt
      ? (rt.prompt.length > 100 ? `${rt.prompt.slice(0, 100)}…` : rt.prompt)
      : '（无文本指令）';
    els.modalLayer.innerHTML = `
      <div class="modal-card" role="dialog" aria-modal="true" aria-label="${isEditMode ? '回退并重新编辑' : '回退对话确认'}">
        <div class="modal-header">
          <h3>${isEditMode ? '回退并重新编辑' : '回退到此位置'}</h3>
          <button type="button" class="btn btn-ghost btn-xs" data-action="close-modal">×</button>
        </div>
        <p class="onboarding-sub">将把当前对话回退到下面这条指令之前，共移除 <strong>${rt.removedCount}</strong> 轮对话记录（不会撤销已修改的本地文件）：</p>
        <div class="revert-preview-box">${escapeHtml(preview)}</div>
        <label class="worktree-toggle">
          <input id="revert-restore-prompt" type="checkbox" ${isEditMode ? 'checked' : ''}>
          <span>将该条指令放回输入框，方便修改后重发</span>
        </label>
        <div class="modal-footer">
          <button type="button" class="btn btn-xs" data-action="close-modal">取消</button>
          <button type="button" class="btn btn-primary btn-xs" data-action="confirm-revert-turn">${isEditMode ? '回退并编辑' : '确认回退'}</button>
        </div>
      </div>
    `;
    return;
  }

  if (goalModal) {
    const thread = getActiveThread(state);
    const existing = thread?.goal || null;
    const statusMeta = existing ? getGoalStatusMeta(existing.status) : null;
    els.modalLayer.innerHTML = `
      <div class="modal-card" role="dialog" aria-modal="true" aria-label="持续目标模式">
        <div class="modal-header">
          <div class="modal-header-title">
            ${ICONS.target}
            <h3>持续目标模式 (Goals)</h3>
            ${statusMeta ? `<span class="goal-pill is-${escapeHtml(statusMeta.tone)}"><span class="goal-status-dot is-${escapeHtml(statusMeta.tone)}"></span><span>${escapeHtml(statusMeta.label)}</span></span>` : ''}
          </div>
          <button type="button" class="btn btn-ghost btn-xs" data-action="close-modal">${ICONS.close}</button>
        </div>
        <p class="onboarding-sub">设定明确目标后，Codex 将持续推进直至完成、暂停、受阻或达到 Token 预算上限。${!thread ? '提交时将在当前项目自动创建新对话。' : ''}</p>
        <form id="modal-goal-form" class="goal-form">
          <div class="form-field">
            <label for="goal-objective-input">持续目标描述</label>
            <textarea id="goal-objective-input" class="goal-textarea" rows="3" placeholder="例如：修复所有失败的单元测试并确保构建通过，不要遗漏边界情况" ${goalModal.saving ? 'disabled' : ''}>${escapeHtml(goalModal.objective)}</textarea>
          </div>
          <div class="form-field">
            <label for="goal-budget-input">Token 预算上限（可选）</label>
            <input id="goal-budget-input" type="number" min="0" step="10000" class="text-input" value="${escapeHtml(goalModal.tokenBudget)}" placeholder="留空表示不限" ${goalModal.saving ? 'disabled' : ''}>
          </div>
          ${existing
            ? `<div class="goal-modal-stats">已用 ${formatCompactNumber(existing.tokensUsed || 0)} tokens · 已耗时 ${escapeHtml(formatDurationCompact(existing.timeUsedSeconds || 0))}</div>`
            : ''}
          ${goalModal.error ? `<div class="inline-alert inline-alert-error">${escapeHtml(goalModal.error)}</div>` : ''}
          <div class="modal-footer goal-modal-footer">
            <div>
              ${goalModal.hasExisting
                ? `<button type="button" class="btn btn-danger btn-xs" data-action="clear-goal" ${goalModal.saving ? 'disabled' : ''}>清除目标</button>`
                : ''}
            </div>
            <div class="goal-modal-footer-right">
              <button type="button" class="btn btn-xs" data-action="close-modal" ${goalModal.saving ? 'disabled' : ''}>取消</button>
              <button type="submit" class="btn btn-primary btn-xs" ${goalModal.saving ? 'disabled' : ''}>${goalModal.saving ? '保存中...' : (goalModal.hasExisting ? '保存目标' : '开启持续模式')}</button>
            </div>
          </div>
        </form>
      </div>
    `;
    return;
  }

  if (cliSettingsModal.open) {
    const cfg = state.cliSettings?.config || {};
    const profiles = Array.isArray(state.cliSettings?.permissionProfiles)
      ? state.cliSettings.permissionProfiles
      : [];
    const commonCount = cliFeatures.filter(isCommonCliFeature).length;
    const enabledCount = cliFeatures.filter((f) => f.enabled).length;
    const configItems = [
      { label: '默认模型', value: formatConfigValue(cfg.model) },
      { label: '模型提供方', value: formatConfigValue(cfg.modelProvider) },
      { label: '推理强度', value: formatConfigValue(cfg.modelReasoningEffort) },
      { label: '推理摘要', value: formatConfigValue(cfg.modelReasoningSummary) },
      { label: '速率档位', value: formatConfigValue(cfg.serviceTier) },
      { label: '审批策略', value: formatConfigValue(cfg.approvalPolicy) },
      { label: '审批审查', value: formatConfigValue(cfg.approvalsReviewer) },
      { label: '沙盒模式', value: formatConfigValue(cfg.sandboxMode) },
      { label: '联网搜索', value: formatConfigValue(cfg.webSearch) },
      ...(cfg.planModeReasoningEffort ? [{ label: 'Plan 推理强度', value: formatConfigValue(cfg.planModeReasoningEffort) }] : []),
    ];

    els.modalLayer.innerHTML = `
      <div class="modal-card is-wide is-cli-settings" role="dialog" aria-modal="true" aria-label="Codex CLI 设置">
        <div class="modal-header">
          <div class="modal-header-title">
            ${ICONS.settings}
            <h3>Codex CLI 设置（动态读取）</h3>
          </div>
          <div class="cli-settings-header-actions">
            <button type="button" class="btn btn-ghost btn-icon ${cliSettingsModal.loading ? 'is-spinning' : ''}" data-action="refresh-cli-settings" ${cliSettingsModal.loading ? 'disabled' : ''} title="重新读取 Codex CLI 配置">${ICONS.refresh}</button>
            <button type="button" class="btn btn-ghost btn-icon" data-action="close-modal" title="关闭">${ICONS.close}</button>
          </div>
        </div>
        <div class="cli-settings-note">实时读取自 Codex CLI（特性开关仅写入 [features]，绝不改动你的自定义模型配置）。</div>
        ${cliSettingsModal.error ? `<div class="inline-alert inline-alert-error">${escapeHtml(cliSettingsModal.error)}</div>` : ''}
        <div class="cli-settings-body">
          <section class="cli-settings-section">
            <div class="cli-section-title">当前生效配置 <code>config/read</code></div>
            <div class="cli-config-grid">
              ${configItems.map((it) => `
                <div class="cli-config-item">
                  <span class="cli-config-label">${escapeHtml(it.label)}</span>
                  <span class="cli-config-value" title="${escapeHtml(it.value)}">${escapeHtml(it.value)}</span>
                </div>
              `).join('')}
            </div>
            ${profiles.length > 0
              ? `
                <div class="cli-profiles-row">
                  <span class="cli-config-label">权限档案</span>
                  <div class="cli-profiles-list">
                    ${profiles.map((p) => {
                      const allowed = p.allowed !== false;
                      return `<span class="badge ${allowed ? 'badge-ok' : 'badge-warn'}" title="${escapeHtml(p.description || '')}">${escapeHtml(p.id)}${allowed ? '' : ' · 禁用'}</span>`;
                    }).join('')}
                  </div>
                </div>
              `
              : ''}
          </section>
          <section class="cli-settings-section">
            <div class="cli-section-title">特性开关 <code>experimentalFeature/list</code></div>
            <div class="cli-features-toolbar">
              <input id="cli-feature-search" type="search" class="text-input cli-feature-search" value="${escapeHtml(cliSettingsModal.search)}" placeholder="搜索特性名或说明..." autocomplete="off">
              <div id="cli-feature-filters" class="cli-filter-pills">
                <button type="button" class="chip-btn ${cliSettingsModal.filter === 'common' ? 'is-active' : ''}" data-action="set-cli-feature-filter" data-filter="common">Beta / 常用 (${commonCount})</button>
                <button type="button" class="chip-btn ${cliSettingsModal.filter === 'enabled' ? 'is-active' : ''}" data-action="set-cli-feature-filter" data-filter="enabled">已开启 (${enabledCount})</button>
                <button type="button" class="chip-btn ${cliSettingsModal.filter === 'all' ? 'is-active' : ''}" data-action="set-cli-feature-filter" data-filter="all">全部 (${cliFeatures.length})</button>
              </div>
            </div>
            <div id="cli-feature-list" class="cli-feature-list">
              ${cliSettingsModal.loading && cliFeatures.length === 0
                ? '<div class="drawer-empty">正在读取 Codex CLI 特性开关...</div>'
                : renderCliFeatureRowsHtml(state)}
            </div>
          </section>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-xs" data-action="close-modal">关闭</button>
        </div>
      </div>
    `;
    return;
  }

  if (state.patchModal) {
    const { patch, branch } = state.patchModal;
    els.modalLayer.innerHTML = `
      <div class="modal-card is-wide" role="dialog" aria-modal="true" aria-label="导出 Patch">
        <div class="modal-header">
          <h3>导出 Patch · ${escapeHtml(branch)}</h3>
          <button type="button" class="btn btn-ghost btn-xs" data-action="close-modal">×</button>
        </div>
        <textarea class="patch-textarea" readonly>${escapeHtml(patch || '(当前工作区无差异内容)')}</textarea>
        <div class="modal-footer">
          <button type="button" class="btn btn-xs" data-action="copy-patch">复制 Patch</button>
          <button type="button" class="btn btn-primary btn-xs" data-action="download-patch">下载 .patch</button>
        </div>
      </div>
    `;
    return;
  }

  if (archiveModalOpen) {
    const projectMap = new Map(state.projects.map((p) => [p.id, p]));
    const validIds = new Set(archivedThreads.map((t) => t.id));
    for (const id of Array.from(selectedArchiveIds)) {
      if (!validIds.has(id)) selectedArchiveIds.delete(id);
    }
    const allSelected = archivedThreads.length > 0 && archivedThreads.every((t) => selectedArchiveIds.has(t.id));
    const selectedCount = selectedArchiveIds.size;

    const listHtml = archivedThreads.length === 0
      ? '<div class="drawer-empty">当前没有已归档的对话</div>'
      : `
        <div class="archive-list">
          ${archivedThreads.map((t) => {
            const proj = projectMap.get(t.projectId);
            const checked = selectedArchiveIds.has(t.id);
            return `
              <div class="archive-row ${checked ? 'is-selected' : ''}">
                <label class="archive-check-wrap">
                  <input
                    type="checkbox"
                    class="archive-checkbox"
                    data-action="toggle-archive-select"
                    data-thread-id="${escapeHtml(t.id)}"
                    ${checked ? 'checked' : ''}
                  >
                </label>
                <button
                  type="button"
                  class="archive-row-main"
                  data-action="preview-archived-thread"
                  data-thread-id="${escapeHtml(t.id)}"
                  title="点击预览该对话内容"
                >
                  <div class="archive-row-title">${escapeHtml(t.title || '新对话')}</div>
                  <div class="archive-row-meta">
                    ${proj ? `<span class="badge badge-neutral">${escapeHtml(proj.name)}</span>` : ''}
                    ${t.model && t.model !== 'default' ? `<span class="mono-stat">${escapeHtml(t.model)}</span>` : ''}
                    <span>${escapeHtml(formatTime(t.updatedAt || t.createdAt))}</span>
                  </div>
                </button>
                <div class="archive-row-actions">
                  <button type="button" class="btn btn-xs" data-action="restore-archived-one" data-thread-id="${escapeHtml(t.id)}" title="恢复到活跃列表">恢复</button>
                  <button type="button" class="mini-icon-btn is-danger" data-action="ask-delete-thread" data-thread-id="${escapeHtml(t.id)}" title="彻底删除">${ICONS.close}</button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `;

    els.modalLayer.innerHTML = `
      <div class="modal-card is-folder-picker" role="dialog" aria-modal="true" aria-label="已归档对话列表">
        <div class="modal-header">
          <h3>已归档对话 (${archivedThreads.length})</h3>
          <button type="button" class="btn btn-ghost btn-xs" data-action="close-modal">×</button>
        </div>
        ${archivedThreads.length > 0
          ? `<div class="archive-toolbar">
              <label class="worktree-toggle">
                <input type="checkbox" data-action="toggle-archive-select-all" ${allSelected ? 'checked' : ''}>
                <span>全选 (${selectedCount}/${archivedThreads.length})</span>
              </label>
              <span class="meta-dim">点击标题可预览内容，勾选后可批量恢复</span>
            </div>`
          : ''}
        ${listHtml}
        <div class="modal-footer archive-footer">
          <button type="button" class="btn btn-xs" data-action="close-modal">关闭</button>
          <div class="archive-footer-right">
            ${archivedThreads.length > 0
              ? `<button type="button" class="btn btn-xs" data-action="restore-archived-all">全部恢复</button>`
              : ''}
            <button type="button" class="btn btn-primary btn-xs" data-action="restore-archived-selected" ${selectedCount === 0 ? 'disabled' : ''}>恢复所选${selectedCount > 0 ? ` (${selectedCount})` : ''}</button>
          </div>
        </div>
      </div>
    `;
    return;
  }

  if (infoModal) {
    const itemsHtml = infoModal.items.length > 0
      ? `
        <div class="info-modal-list">
          ${infoModal.items.map((it) => `
            <div class="info-modal-row">
              <div class="info-modal-head">
                <span class="info-modal-name">${escapeHtml(it.name)}</span>
                ${it.meta ? `<span class="badge badge-neutral">${escapeHtml(it.meta)}</span>` : ''}
              </div>
              ${it.desc ? `<div class="info-modal-desc">${escapeHtml(it.desc)}</div>` : ''}
            </div>
          `).join('')}
        </div>
      `
      : `<div class="drawer-empty">${escapeHtml(infoModal.emptyText || '暂无数据')}</div>`;
    els.modalLayer.innerHTML = `
      <div class="modal-card is-folder-picker" role="dialog" aria-modal="true" aria-label="${escapeHtml(infoModal.title)}">
        <div class="modal-header">
          <h3>${escapeHtml(infoModal.title)}</h3>
          <button type="button" class="btn btn-ghost btn-xs" data-action="close-modal">${ICONS.close}</button>
        </div>
        ${itemsHtml}
        <div class="modal-footer">
          <button type="button" class="btn btn-xs" data-action="close-modal">关闭</button>
        </div>
      </div>
    `;
  }
}

function renderToast(state) {
  if (!state.toast) {
    els.toastLayer.classList.add('hidden');
    els.toastLayer.innerHTML = '';
    return;
  }
  const cls = state.toast.type === 'error' ? ' is-error' : '';
  const jumpBtn = state.toast.jumpThreadId
    ? `<button type="button" class="toast-jump-btn" data-action="jump-toast-thread" data-thread-id="${escapeHtml(state.toast.jumpThreadId)}">查看</button>`
    : '';
  els.toastLayer.classList.remove('hidden');
  els.toastLayer.innerHTML = `<div class="toast-pill${cls}"><span>${escapeHtml(state.toast.message)}</span>${jumpBtn}</div>`;
}

// =========================================================================
// Event Delegation & Keyboard Handling
// =========================================================================

function bindGlobalEvents() {
  const signal = appAbortController.signal;
  const on = (el, type, handler, opts) => {
    if (!el || typeof el.addEventListener !== 'function') return;
    const listenerOpts = typeof opts === 'boolean'
      ? { capture: opts, signal }
      : { ...(opts || {}), signal };
    el.addEventListener(type, handler, listenerOpts);
  };

  // Capture <details> toggle events so open blocks remain open across streaming updates
  const handleDetailsToggle = (ev) => {
    const detailsEl = ev.target;
    if (!(detailsEl instanceof HTMLDetailsElement)) return;
    const key = detailsEl.getAttribute('data-block-key');
    if (!key) return;
    const expanded = store.getState().expandedKeys;
    if (detailsEl.open) {
      expanded.add(key);
    } else {
      expanded.delete(key);
    }
  };
  on(els.chatContent, 'toggle', handleDetailsToggle, true);
  on(els.diffDrawer, 'toggle', handleDetailsToggle, true);

  on(els.chatScroll, 'scroll', () => {
    autoScrollEnabled = isNearBottom(els.chatScroll);
    els.scrollBottomBtn.classList.toggle('hidden', autoScrollEnabled);
    if (turnRailScrollRaf === null) {
      turnRailScrollRaf = requestAnimationFrame(() => {
        turnRailScrollRaf = null;
        updateActiveTurnRailItem();
      });
    }
  });

  on(els.scrollBottomBtn, 'click', () => {
    autoScrollEnabled = true;
    scrollToBottom(true);
  });

  on(els.sidebarBackdrop, 'click', () => {
    store.getState().sidebarOpen = false;
    store.notify(true);
  });

  // Drag-to-resize left sidebar
  if (els.leftResizer) {
    let dragging = false;
    let activePointerId = null;

    const finishDrag = () => {
      if (!dragging) return;
      dragging = false;
      els.sidebar.classList.remove('is-resizing');
      els.leftResizer.classList.remove('is-dragging');
      document.body.classList.remove('is-col-resizing');
      if (activePointerId !== null) {
        try {
          els.leftResizer.releasePointerCapture(activePointerId);
        } catch {
          // ignore
        }
        activePointerId = null;
      }
      if (leftSidebarCustomWidth) {
        try {
          window.localStorage?.setItem(LEFT_SIDEBAR_WIDTH_STORAGE_KEY, String(leftSidebarCustomWidth));
        } catch {
          // ignore storage blocks
        }
      }
    };

    on(els.leftResizer, 'pointerdown', (ev) => {
      const state = store.getState();
      if (ev.button !== 0 || state.layoutMode === 'narrow' || state.sidebarCollapsed) return;
      ev.preventDefault();
      dragging = true;
      activePointerId = ev.pointerId;
      els.sidebar.classList.add('is-resizing');
      els.leftResizer.classList.add('is-dragging');
      document.body.classList.add('is-col-resizing');
      try {
        els.leftResizer.setPointerCapture(ev.pointerId);
      } catch {
        // ignore
      }
    });

    on(els.leftResizer, 'pointermove', (ev) => {
      if (!dragging) return;
      const state = store.getState();
      if (state.layoutMode === 'narrow' || state.sidebarCollapsed) {
        finishDrag();
        return;
      }
      const rect = rootEl.getBoundingClientRect();
      const nextWidth = clampLeftSidebarWidth(ev.clientX - rect.left, state);
      leftSidebarCustomWidth = nextWidth;
      els.sidebar.style.width = `${nextWidth}px`;
    });

    on(els.leftResizer, 'pointerup', finishDrag);
    on(els.leftResizer, 'pointercancel', finishDrag);

    on(els.leftResizer, 'dblclick', () => {
      leftSidebarCustomWidth = null;
      els.sidebar.style.width = '';
      try {
        window.localStorage?.removeItem(LEFT_SIDEBAR_WIDTH_STORAGE_KEY);
      } catch {
        // ignore
      }
      showToast('已恢复左侧栏默认宽度');
    });
  }

  // Drag-to-resize right panel (Status / Side Chat / Diff)
  if (els.rightResizer) {
    let dragging = false;
    let activePointerId = null;

    const finishDrag = () => {
      if (!dragging) return;
      dragging = false;
      els.diffDrawer.classList.remove('is-resizing');
      els.rightResizer.classList.remove('is-dragging');
      document.body.classList.remove('is-col-resizing');
      if (activePointerId !== null) {
        try {
          els.rightResizer.releasePointerCapture(activePointerId);
        } catch {
          // ignore
        }
        activePointerId = null;
      }
      if (rightPanelCustomWidth) {
        try {
          window.localStorage?.setItem(RIGHT_PANEL_WIDTH_STORAGE_KEY, String(rightPanelCustomWidth));
        } catch {
          // ignore storage blocks
        }
      }
    };

    on(els.rightResizer, 'pointerdown', (ev) => {
      if (ev.button !== 0 || store.getState().layoutMode === 'narrow') return;
      ev.preventDefault();
      dragging = true;
      activePointerId = ev.pointerId;
      els.diffDrawer.classList.add('is-resizing');
      els.rightResizer.classList.add('is-dragging');
      document.body.classList.add('is-col-resizing');
      try {
        els.rightResizer.setPointerCapture(ev.pointerId);
      } catch {
        // ignore
      }
    });

    on(els.rightResizer, 'pointermove', (ev) => {
      if (!dragging) return;
      const rect = rootEl.getBoundingClientRect();
      const dragState = store.getState();
      const rightEdge = dragState.layoutMode === 'narrow' ? rect.right : rect.right - 8;
      const nextWidth = clampRightPanelWidth(rightEdge - ev.clientX, dragState);
      rightPanelCustomWidth = nextWidth;
      els.diffDrawer.style.width = `${nextWidth}px`;
      applyLeftSidebarWidth(dragState);
    });

    on(els.rightResizer, 'pointerup', finishDrag);
    on(els.rightResizer, 'pointercancel', finishDrag);

    on(els.rightResizer, 'dblclick', () => {
      rightPanelCustomWidth = null;
      els.diffDrawer.style.width = '';
      applyLeftSidebarWidth(store.getState());
      try {
        window.localStorage?.removeItem(RIGHT_PANEL_WIDTH_STORAGE_KEY);
      } catch {
        // ignore
      }
      showToast('已恢复右侧栏默认宽度');
    });
  }

  on(els.composerInput, 'input', () => {
    autoResizeTextarea();
    updateSlashMenuFromInput();
    if (!slashMenu.open) {
      updateMentionMenuFromInput();
    } else {
      closeMentionMenu();
    }
  });
  on(els.composerInput, 'paste', (ev) => {
    const items = ev.clipboardData?.items;
    if (!items) return;
    const files = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      ev.preventDefault();
      void handleBrowserFilesUpload(files);
    }
  });
  on(els.composerFileInput, 'change', (ev) => {
    const input = ev.target;
    if (input instanceof HTMLInputElement && input.files?.length) {
      void handleBrowserFilesUpload(input.files);
      input.value = '';
    }
  });
  on(els.composerCard, 'dragover', (ev) => {
    ev.preventDefault();
    els.composerCard.classList.add('is-dragover');
  });
  on(els.composerCard, 'dragleave', () => {
    els.composerCard.classList.remove('is-dragover');
  });
  on(els.composerCard, 'drop', (ev) => {
    ev.preventDefault();
    els.composerCard.classList.remove('is-dragover');
    if (ev.dataTransfer?.files?.length) {
      void handleBrowserFilesUpload(ev.dataTransfer.files);
    }
  });
  on(els.diffDrawer, 'input', (ev) => {
    const t = ev.target;
    if (t instanceof HTMLTextAreaElement && t.id === 'side-chat-input') {
      const draftKey = t.getAttribute('data-side-chat-draft-key');
      if (draftKey) {
        if (t.value) sideChatDrafts.set(draftKey, t.value);
        else sideChatDrafts.delete(draftKey);
      } else {
        const st = store.getState();
        setSideChatDraft(getSideChatKey(st), getActiveSideChat(st).id, t.value);
      }
    }
  });
  on(els.diffDrawer, 'keydown', (ev) => {
    const t = ev.target;
    if (t instanceof HTMLTextAreaElement && t.id === 'side-chat-input' && ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      void handleSendSideChat();
    }
  });
  on(els.composerInput, 'keydown', (ev) => {
    if (mentionMenu.open && mentionMenu.items.length > 0 && !ev.isComposing) {
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        mentionMenu.selectedIndex = (mentionMenu.selectedIndex + 1) % mentionMenu.items.length;
        renderMentionMenu();
        return;
      }
      if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        mentionMenu.selectedIndex = (mentionMenu.selectedIndex - 1 + mentionMenu.items.length) % mentionMenu.items.length;
        renderMentionMenu();
        return;
      }
      if ((ev.key === 'Enter' && !ev.shiftKey) || ev.key === 'Tab') {
        ev.preventDefault();
        applyMentionSelection(mentionMenu.items[mentionMenu.selectedIndex]);
        return;
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        closeMentionMenu();
        return;
      }
    }
    if (slashMenu.open && slashMenu.items.length > 0 && !ev.isComposing) {
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        slashMenu.selectedIndex = (slashMenu.selectedIndex + 1) % slashMenu.items.length;
        renderSlashMenu();
        return;
      }
      if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        slashMenu.selectedIndex = (slashMenu.selectedIndex - 1 + slashMenu.items.length) % slashMenu.items.length;
        renderSlashMenu();
        return;
      }
      if (ev.key === 'Tab') {
        ev.preventDefault();
        applySlashSelection(slashMenu.items[slashMenu.selectedIndex], { executeImmediate: false });
        return;
      }
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        applySlashSelection(slashMenu.items[slashMenu.selectedIndex], { executeImmediate: true });
        return;
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        closeSlashMenu();
        return;
      }
    }
    if (ev.key === 'Enter' && ev.altKey && !ev.isComposing) {
      const state = store.getState();
      const activeThread = getActiveThread(state);
      const pendingQuestion = activeThread ? getActivePendingUserInput(state) : null;
      if (activeThread && !pendingQuestion && (activeThread.status === 'running' || activeThread.status === 'waiting_approval')) {
        ev.preventDefault();
        void handleQueueComposer();
        return;
      }
    }
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      handleSendComposer();
    }
  });

  on(els.composerControls, 'change', (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLElement)) return;
    const control = target.getAttribute('data-control');
    if (!control) return;

    if (control === 'project') {
      handleControlChange({ projectId: target.value });
    } else if (control === 'model') {
      handleControlChange({ model: target.value });
    } else if (control === 'effort') {
      handleControlChange({ reasoningEffort: target.value });
    } else if (control === 'permission') {
      handleControlChange({ permissionMode: target.value });
    } else if (control === 'worktree') {
      handleControlChange({ workspaceMode: target.checked ? 'worktree' : 'direct' });
    }
  });

  // Delegated clicks across the entire app shell
  on(rootEl, 'click', async (ev) => {
    const rawTarget = ev.target;
    const target = rawTarget instanceof Element ? rawTarget : rawTarget?.parentElement;
    if (!target) return;

    // Code block wrap toggle from markdown.js
    const wrapCodeBtn = target.closest('[data-toggle-code-wrap]');
    if (wrapCodeBtn) {
      const block = wrapCodeBtn.closest('.md-code-block');
      if (block) {
        const isWrapped = block.classList.toggle('is-wrapped');
        wrapCodeBtn.classList.toggle('is-active', isWrapped);
        wrapCodeBtn.setAttribute('aria-pressed', String(isWrapped));
      }
      return;
    }

    // Code block fold/expand toggle from markdown.js
    const foldCodeBtn = target.closest('[data-toggle-code-fold]');
    if (foldCodeBtn) {
      const block = foldCodeBtn.closest('.md-code-block');
      if (block) {
        const isClamped = block.classList.toggle('is-clamped');
        const headerFoldBtn = block.querySelector('.md-code-header [data-toggle-code-fold]');
        if (headerFoldBtn) {
          const lineCount = headerFoldBtn.getAttribute('data-line-count') || foldCodeBtn.getAttribute('data-line-count') || '';
          headerFoldBtn.textContent = isClamped
            ? (lineCount ? `展开 (${lineCount} 行)` : '展开')
            : '收起';
          headerFoldBtn.setAttribute('aria-expanded', String(!isClamped));
        }
      }
      return;
    }

    // Code block copy button from markdown.js
    const copyCodeBtn = target.closest('[data-copy-code]');
    if (copyCodeBtn) {
      const codeEl = copyCodeBtn.closest('.md-code-block')?.querySelector('pre code');
      if (codeEl) {
        await copyText(codeEl.textContent || '', '已复制代码');
        flashCopyFeedback(copyCodeBtn);
      }
      return;
    }

    // Markdown table copy button
    const copyTableBtn = target.closest('[data-copy-table]');
    if (copyTableBtn) {
      const tableEl = copyTableBtn.closest('.md-table-wrap')?.querySelector('table');
      if (tableEl) {
        const rows = Array.from(tableEl.querySelectorAll('tr')).map((tr) =>
          Array.from(tr.querySelectorAll('th, td')).map((cell) => (cell.textContent || '').replace(/\s+/g, ' ').trim())
        );
        if (rows.length > 0) {
          const mdLines = [
            `| ${rows[0].join(' | ')} |`,
            `| ${rows[0].map(() => '---').join(' | ')} |`,
            ...rows.slice(1).map((r) => `| ${r.join(' | ')} |`),
          ];
          await copyText(mdLines.join('\n'), '已复制表格');
          if (copyTableBtn._copyTimer) clearTimeout(copyTableBtn._copyTimer);
          copyTableBtn.classList.add('is-copied');
          copyTableBtn._copyTimer = setTimeout(() => {
            copyTableBtn.classList.remove('is-copied');
            copyTableBtn._copyTimer = null;
          }, 1500);
        }
      }
      return;
    }

    // Inline file/directory chip: click to open/preview, Shift+click to copy path
    const openFileChip = target.closest('[data-open-file]');
    if (openFileChip) {
      const openPath = openFileChip.getAttribute('data-open-file') || '';
      const copyPath = openFileChip.getAttribute('data-copy-path') || openPath;
      if (ev.shiftKey) {
        if (copyPath) {
          await copyText(copyPath, `已复制路径: ${copyPath}`);
        }
      } else if (openPath) {
        void openFileSource(openPath);
      }
      return;
    }

    // Legacy / attachment copy path
    const fileChipBtn = target.closest('[data-copy-path]');
    if (fileChipBtn) {
      const copyPath = fileChipBtn.getAttribute('data-copy-path') || '';
      if (copyPath) {
        await copyText(copyPath, `已复制路径: ${copyPath}`);
      }
      return;
    }

    // Close open composer / topbar / status bar popover / slash menu when clicking outside
    const stForOutside = store.getState();
    if (
      stForOutside.openDropdown
      && !target.closest('.pill-select-wrap')
      && !target.closest('.topbar-more-wrap')
      && !target.closest('.gsb-popover-wrap')
    ) {
      stForOutside.openDropdown = null;
      store.notify(true);
    }
    if (slashMenu.open && !target.closest('#slash-menu') && target !== els.composerInput) {
      closeSlashMenu();
    }
    if (mentionMenu.open && !target.closest('#mention-menu') && target !== els.composerInput) {
      closeMentionMenu();
    }

    // External http(s) markdown / authorization links (sandboxed MCP App iframe & Sidecar webview)
    const linkEl = target.closest('a.md-link[href]');
    if (linkEl && ev.button === 0) {
      ev.preventDefault();
      ev.stopPropagation();
      void handleOpenExternalLink(linkEl.getAttribute('href') || '');
      return;
    }

    const actionEl = target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.getAttribute('data-action');
    const state = store.getState();

    if (state.openDropdown === 'threadMore' && actionEl.closest('.topbar-more-menu')) {
      state.openDropdown = null;
      store.notify(true);
    }
    if (state.openDropdown === 'statusSubagents' && actionEl.closest('.gsb-popover')) {
      state.openDropdown = null;
      store.notify(true);
    }

    switch (action) {
      case 'toggle-left-sidebar':
        if (state.layoutMode === 'narrow') {
          state.sidebarOpen = !state.sidebarOpen;
        } else {
          state.sidebarCollapsed = !state.sidebarCollapsed;
        }
        store.notify(true);
        break;
      case 'open-sidebar':
        state.sidebarOpen = true;
        store.notify(true);
        break;
      case 'close-sidebar':
        state.sidebarOpen = false;
        store.notify(true);
        break;
      case 'jump-to-turn': {
        const turnId = actionEl.getAttribute('data-turn-id') || '';
        if (!turnId || !els?.chatContent) break;
        const targetTurn = els.chatContent.querySelector(`[data-turn-id="${CSS.escape(turnId)}"]`);
        if (targetTurn) {
          targetTurn.scrollIntoView({ behavior: 'smooth', block: 'start' });
          els.chatContent.querySelectorAll('.is-turn-flash').forEach((n) => n.classList.remove('is-turn-flash'));
          targetTurn.classList.add('is-turn-flash');
          if (turnFlashTimer !== null) clearTimeout(turnFlashTimer);
          turnFlashTimer = setTimeout(() => {
            targetTurn.classList.remove('is-turn-flash');
            turnFlashTimer = null;
          }, 1100);
          activeTurnRailId = turnId;
          els.turnRail?.querySelectorAll('.turn-rail-item').forEach((btn) => {
            btn.classList.toggle('is-active', btn.getAttribute('data-turn-id') === turnId);
          });
        }
        break;
      }
      case 'toggle-right-panel':
        state.rightPanelUserToggled = true;
        state.rightPanelOpen = !state.rightPanelOpen;
        if (state.rightPanelOpen && state.rightPanelTab === 'subagent' && !subagentInspector.open) {
          state.rightPanelTab = 'side';
        }
        if (!state.rightPanelOpen) {
          resetSubagentInspector();
        }
        store.notify(true);
        if (state.rightPanelOpen && state.rightPanelTab === 'diff' && state.activeThreadId) {
          refreshThreadDiff(state.activeThreadId);
        } else if (state.rightPanelOpen && state.rightPanelTab === 'side') {
          void loadSideChat(state.activeThreadId);
        }
        break;
      case 'open-diff-tab':
        state.rightPanelUserToggled = true;
        if (state.rightPanelOpen && state.rightPanelTab === 'diff') {
          state.rightPanelOpen = false;
        } else {
          resetSubagentInspector();
          state.rightPanelOpen = true;
          state.rightPanelTab = 'diff';
        }
        store.notify(true);
        if (state.rightPanelOpen && state.activeThreadId) {
          refreshThreadDiff(state.activeThreadId);
        }
        break;
      case 'open-subagent':
        openSubagentInspector({
          agentThreadId: actionEl.getAttribute('data-agent-thread-id') || '',
          label: actionEl.getAttribute('data-agent-label') || '',
          model: actionEl.getAttribute('data-agent-model') || '',
          status: actionEl.getAttribute('data-agent-status') || '',
        });
        break;
      case 'close-subagent-detail':
        closeSubagentInspector();
        break;
      case 'refresh-subagent':
        if (subagentInspector.agentThreadId) {
          void fetchSubagentDetail(subagentInspector.agentThreadId);
        }
        break;
      case 'copy-subagent-id': {
        const sid = actionEl.getAttribute('data-agent-thread-id') || '';
        if (sid) {
          await copyText(`codex resume ${sid}`, '已复制子代理恢复命令');
          flashCopyFeedback(actionEl);
        }
        break;
      }
      case 'open-side-chat':
        if (state.rightPanelOpen && state.rightPanelTab === 'side') {
          state.rightPanelUserToggled = true;
          state.rightPanelOpen = false;
          store.notify(true);
        } else {
          openSideChatTab();
        }
        break;
      case 'send-side-chat':
        void handleSendSideChat();
        break;
      case 'abort-side-chat':
        void handleAbortSideChat();
        break;
      case 'reset-side-chat':
        void handleResetSideChat();
        break;
      case 'select-side-chat':
        handleSelectSideChat(actionEl.getAttribute('data-side-chat-id') || '');
        break;
      case 'create-side-chat':
        void handleCreateSideChat();
        break;
      case 'delete-side-chat':
        ev.stopPropagation();
        void handleDeleteSideChat(actionEl.getAttribute('data-side-chat-id') || '');
        break;
      case 'pick-attachments':
        void handlePickAttachments();
        break;
      case 'remove-attachment':
        removeComposerAttachment(actionEl.getAttribute('data-path') || '');
        break;
      case 'pick-mention-item': {
        const idx = Number(actionEl.getAttribute('data-mention-index'));
        const item = Number.isInteger(idx) ? mentionMenu.items[idx] : null;
        if (item) applyMentionSelection(item);
        break;
      }
      case 'set-right-tab': {
        const rawTab = actionEl.getAttribute('data-tab');
        const tab = rawTab === 'diff' ? 'diff' : (rawTab === 'preview' ? 'preview' : 'side');
        resetSubagentInspector();
        state.rightPanelUserToggled = true;
        state.rightPanelOpen = true;
        state.rightPanelTab = tab;
        store.notify(true);
        if (tab === 'diff' && state.activeThreadId) {
          refreshThreadDiff(state.activeThreadId);
        } else if (tab === 'side') {
          void loadSideChat(state.activeThreadId);
        } else if (tab === 'preview') {
          scrollPreviewTargetLineIntoView();
        }
        break;
      }
      case 'toggle-right-tab': {
        const tab = actionEl.getAttribute('data-tab') === 'diff' ? 'diff' : 'side';
        if (state.rightPanelOpen && state.rightPanelTab === tab) {
          state.rightPanelUserToggled = true;
          state.rightPanelOpen = false;
          resetSubagentInspector();
          store.notify(true);
        } else if (tab === 'side') {
          openSideChatTab();
        } else {
          resetSubagentInspector();
          state.rightPanelUserToggled = true;
          state.rightPanelOpen = true;
          state.rightPanelTab = 'diff';
          store.notify(true);
          if (state.activeThreadId) {
            refreshThreadDiff(state.activeThreadId);
          }
        }
        break;
      }
      case 'toggle-fast-tier': {
        const tierId = actionEl.getAttribute('data-tier-id') || '';
        if (!tierId) break;
        const thread = getActiveThread(state);
        const currentModel = thread ? (thread.model || 'default') : (state.draft.model || 'default');
        const currentServiceTier = thread ? (thread.serviceTier || '') : (state.draft.serviceTier || '');
        const effectiveDefaultTier = getEffectiveDefaultServiceTier(state, currentModel);
        const isFastActive = currentServiceTier === tierId || (!currentServiceTier && effectiveDefaultTier === tierId);
        const nextTier = isFastActive
          ? (effectiveDefaultTier === tierId ? 'default' : '')
          : tierId;
        void handleControlChange({ serviceTier: nextTier });
        break;
      }
      case 'toggle-dropdown': {
        const dd = actionEl.getAttribute('data-dropdown');
        state.openDropdown = state.openDropdown === dd ? null : dd;
        store.notify(true);
        break;
      }
      case 'select-dropdown-item': {
        const dd = actionEl.getAttribute('data-dropdown');
        const val = actionEl.getAttribute('data-value') ?? '';
        state.openDropdown = null;
        if (dd === 'project') {
          void handleControlChange({ projectId: val });
        } else if (dd === 'model') {
          void handleControlChange({ model: val });
        } else if (dd === 'effort') {
          void handleControlChange({ reasoningEffort: val });
        } else if (dd === 'serviceTier') {
          void handleControlChange({ serviceTier: val });
        } else if (dd === 'approvalsReviewer') {
          void handleControlChange({ approvalsReviewer: val });
        } else if (dd === 'permission') {
          void handleControlChange({ permissionMode: val });
        } else if (dd === 'sideModel') {
          void handleUpdateSideChatConfig({ model: val });
        } else if (dd === 'sideEffort') {
          void handleUpdateSideChatConfig({ reasoningEffort: val });
        } else {
          store.notify(true);
        }
        break;
      }
      case 'toggle-worktree-pill': {
        const nextMode = state.draft.workspaceMode === 'worktree' ? 'direct' : 'worktree';
        void handleControlChange({ workspaceMode: nextMode });
        break;
      }
      case 'copy-cwd': {
        const p = actionEl.getAttribute('data-path') || '';
        if (p) {
          await copyText(p, '已复制工作目录路径');
        }
        break;
      }
      case 'open-add-project':
        openAddProjectModal();
        break;
      case 'pick-native-dir':
        void handlePickNativeDirectory(actionEl.getAttribute('data-target') || 'modal');
        break;
      case 'browse-dir': {
        const targetPath = actionEl.getAttribute('data-path') || '';
        if (targetPath) {
          void loadFolderBrowser(targetPath, folderBrowser.showHidden);
        }
        break;
      }
      case 'browse-from-input': {
        const inputVal = els.modalLayer.querySelector('#modal-project-path')?.value?.trim() || '';
        void loadFolderBrowser(inputVal, folderBrowser.showHidden);
        break;
      }
      case 'toggle-browser-hidden': {
        const checked = Boolean(actionEl instanceof HTMLInputElement ? actionEl.checked : !folderBrowser.showHidden);
        void loadFolderBrowser(folderBrowser.currentPath, checked);
        break;
      }
      case 'select-folder-direct': {
        const targetPath = actionEl.getAttribute('data-path') || '';
        if (targetPath) {
          void handleAddProjectSubmit(
            targetPath,
            els.modalLayer.querySelector('#modal-project-name')?.value || '',
            els.modalLayer.querySelector('#modal-project-error'),
            actionEl
          );
        }
        break;
      }
      case 'add-workspace-direct': {
        const targetPath = actionEl.getAttribute('data-path') || '';
        if (targetPath) {
          void handleAddProjectSubmit(
            targetPath,
            '',
            els.modalLayer.querySelector('#modal-project-error') || els.chatContent.querySelector('#onboard-error'),
            actionEl
          );
        }
        break;
      }
      case 'pick-slash-item': {
        const idx = Number(actionEl.getAttribute('data-slash-index'));
        const item = Number.isInteger(idx) ? slashMenu.items[idx] : null;
        if (item) {
          applySlashSelection(item, { executeImmediate: true });
        }
        break;
      }
      case 'close-modal':
        state.addProjectModalOpen = false;
        state.deleteThreadTarget = null;
        restartConfirmOpen = false;
        revertTurnTarget = null;
        goalModal = null;
        cliSettingsModal.open = false;
        state.patchModal = null;
        archiveModalOpen = false;
        infoModal = null;
        store.notify(true);
        break;
      case 'open-goal-modal':
        openGoalModal();
        break;
      case 'toggle-goal-pause':
        void handleToggleGoalPause();
        break;
      case 'clear-goal':
        void handleClearGoal();
        break;
      case 'open-cli-settings':
        openCliSettingsModal();
        break;
      case 'refresh-cli-settings':
        void refreshCliSettings();
        break;
      case 'set-cli-feature-filter': {
        const nextFilter = actionEl.getAttribute('data-filter') || 'common';
        cliSettingsModal.filter = nextFilter;
        lastSig.modal = '';
        store.notify(true);
        break;
      }
      case 'toggle-cli-feature': {
        const fname = actionEl.getAttribute('data-feature-name') || '';
        const enabledNow = actionEl.getAttribute('data-feature-enabled') === '1';
        void handleToggleCliFeature(fname, enabledNow);
        break;
      }
      case 'refresh-bootstrap':
        runBootstrap();
        break;
      case 'restart-plugin':
      case 'restart-app':
        requestPluginRestart();
        break;
      case 'confirm-restart-plugin':
        void executePluginRestart();
        break;
      case 'clear-sidebar-search': {
        sidebarSearchQuery = '';
        const input = els.sidebarMain.querySelector('#sidebar-search-input');
        if (input instanceof HTMLInputElement) {
          input.value = '';
          input.focus();
        }
        updateSidebarScrollOnly(state);
        break;
      }
      case 'new-thread':
        enterNewThreadDraft();
        break;
      case 'new-thread-for-project': {
        ev.stopPropagation();
        const projectId = actionEl.getAttribute('data-project-id');
        if (projectId && collapsedProjectIds.has(projectId)) {
          collapsedProjectIds.delete(projectId);
          saveCollapsedProjects();
        }
        enterNewThreadDraft(projectId);
        break;
      }
      case 'toggle-project-collapse': {
        const projectId = actionEl.getAttribute('data-project-id');
        if (!projectId) break;
        state.activeProjectId = projectId;
        if (collapsedProjectIds.has(projectId)) {
          collapsedProjectIds.delete(projectId);
        } else {
          collapsedProjectIds.add(projectId);
        }
        saveCollapsedProjects();
        store.notify(true);
        break;
      }
      case 'select-project':
        state.activeProjectId = actionEl.getAttribute('data-project-id');
        store.notify(true);
        break;
      case 'remove-project': {
        ev.stopPropagation();
        const projectId = actionEl.getAttribute('data-project-id');
        if (!projectId) break;
        try {
          await api.removeProject(projectId);
          state.projects = state.projects.filter((p) => p.id !== projectId);
          if (state.activeProjectId === projectId) {
            state.activeProjectId = state.projects[0]?.id || null;
          }
          store.notify(true);
          showToast('已从列表移除项目');
        } catch (err) {
          showToast(err?.message || '移除项目失败', 'error');
        }
        break;
      }
      case 'select-thread':
        closeSubagentInspector();
        selectThread(actionEl.getAttribute('data-thread-id'));
        break;
      case 'rename-thread': {
        ev.stopPropagation();
        state.editingThreadId = actionEl.getAttribute('data-thread-id');
        store.notify(true);
        break;
      }
      case 'toggle-archive': {
        ev.stopPropagation();
        const tid = actionEl.getAttribute('data-thread-id');
        const t = state.threads.find((item) => item.id === tid);
        if (!t) break;
        try {
          const nextArchived = !t.archived;
          const updated = await api.updateThread(tid, { archived: nextArchived });
          store.upsertThread(updated);
          if (nextArchived && state.activeThreadId === tid) {
            const next = state.threads.find((item) => item.projectId === t.projectId && !item.archived && item.id !== tid) || null;
            state.activeThreadId = next ? next.id : null;
            store.notify(true);
          }
          showToast(nextArchived ? '已归档，可在左侧底部「已归档对话」列表中恢复' : '已恢复到活跃对话列表', 'success');
        } catch (err) {
          showToast(err?.message || '更新归档状态失败', 'error');
        }
        break;
      }
      case 'open-archive-modal':
        archiveModalOpen = true;
        selectedArchiveIds.clear();
        lastSig.modal = '';
        store.notify(true);
        break;
      case 'toggle-archive-select': {
        const tid = actionEl.getAttribute('data-thread-id');
        if (!tid) break;
        if (selectedArchiveIds.has(tid)) selectedArchiveIds.delete(tid);
        else selectedArchiveIds.add(tid);
        lastSig.modal = '';
        store.notify(true);
        break;
      }
      case 'toggle-archive-select-all': {
        const archived = state.threads.filter((t) => t.archived);
        const allSel = archived.length > 0 && archived.every((t) => selectedArchiveIds.has(t.id));
        selectedArchiveIds.clear();
        if (!allSel) {
          for (const t of archived) selectedArchiveIds.add(t.id);
        }
        lastSig.modal = '';
        store.notify(true);
        break;
      }
      case 'preview-archived-thread': {
        const tid = actionEl.getAttribute('data-thread-id');
        if (!tid) break;
        archiveModalOpen = false;
        closeSubagentInspector();
        selectThread(tid);
        store.notify(true);
        showToast('正在预览已归档对话（如需放回侧栏请在归档列表中恢复）');
        break;
      }
      case 'restore-archived-one': {
        const tid = actionEl.getAttribute('data-thread-id');
        if (!tid) break;
        try {
          const updated = await api.updateThread(tid, { archived: false });
          store.upsertThread(updated);
          selectedArchiveIds.delete(tid);
          if (state.threads.every((t) => !t.archived)) {
            archiveModalOpen = false;
          }
          lastSig.modal = '';
          store.notify(true);
          showToast(`已恢复对话「${updated.title || '新对话'}」`, 'success');
        } catch (err) {
          showToast(err?.message || '恢复对话失败', 'error');
        }
        break;
      }
      case 'restore-archived-selected':
      case 'restore-archived-all': {
        const ids = action === 'restore-archived-all'
          ? state.threads.filter((t) => t.archived).map((t) => t.id)
          : Array.from(selectedArchiveIds);
        if (ids.length === 0) break;
        let restored = 0;
        for (const tid of ids) {
          try {
            const updated = await api.updateThread(tid, { archived: false });
            store.upsertThread(updated);
            selectedArchiveIds.delete(tid);
            restored += 1;
          } catch {
            // continue restoring others
          }
        }
        if (state.threads.every((t) => !t.archived)) {
          archiveModalOpen = false;
        }
        lastSig.modal = '';
        store.notify(true);
        showToast(`已恢复 ${restored} 个对话`, 'success');
        break;
      }
      case 'ask-delete-thread': {
        ev.stopPropagation();
        const tid = actionEl.getAttribute('data-thread-id');
        const t = state.threads.find((item) => item.id === tid);
        if (t) {
          state.deleteThreadTarget = t;
          store.notify(true);
        }
        break;
      }
      case 'confirm-delete-thread': {
        const tid = actionEl.getAttribute('data-thread-id');
        const cb = els.modalLayer.querySelector('#delete-remove-worktree');
        await handleConfirmDeleteThread(tid, cb ? cb.checked : false);
        break;
      }
      case 'copy-turn-prompt': {
        const tid = actionEl.getAttribute('data-turn-id');
        const turns = getActiveTurns(state);
        const turn = turns.find((item) => item.id === tid);
        if (turn?.prompt) {
          await copyText(turn.prompt, '已复制该条指令');
          flashCopyFeedback(actionEl);
        }
        break;
      }
      case 'copy-turn-reply': {
        const tid = actionEl.getAttribute('data-turn-id');
        const turns = getActiveTurns(state);
        const turn = turns.find((item) => item.id === tid);
        const replyText = extractTurnReplyText(turn);
        if (replyText) {
          await copyText(replyText, '已复制回复内容');
          flashCopyFeedback(actionEl);
        }
        break;
      }
      case 'ask-revert-turn':
      case 'edit-turn-prompt': {
        const turnId = actionEl.getAttribute('data-turn-id');
        const thread = getActiveThread(state);
        if (!thread || !turnId) break;
        const turns = getActiveTurns(state);
        const turnIndex = turns.findIndex((item) => item.id === turnId);
        if (turnIndex < 0) break;
        const turn = turns[turnIndex];
        revertTurnTarget = {
          threadId: thread.id,
          turnId: turn.id,
          turnIndex,
          removedCount: turns.length - turnIndex,
          prompt: turn.prompt || '',
          attachments: Array.isArray(turn.attachments) ? turn.attachments : [],
          mode: action === 'edit-turn-prompt' ? 'edit' : 'revert',
        };
        lastSig.modal = '';
        store.notify(true);
        break;
      }
      case 'confirm-revert-turn': {
        if (!revertTurnTarget) break;
        const target = revertTurnTarget;
        const restoreCb = els.modalLayer.querySelector('#revert-restore-prompt');
        const restoreToComposer = restoreCb ? restoreCb.checked : (target.mode === 'edit');
        revertTurnTarget = null;
        lastSig.modal = '';
        store.notify(true);
        await executeRevertThread(target.threadId, {
          turnId: target.turnId,
          restoreToComposer,
        });
        break;
      }
      case 'fork-from-turn': {
        const turnId = actionEl.getAttribute('data-turn-id');
        const thread = getActiveThread(state);
        if (!thread || !turnId) break;
        await executeForkThread(thread.id, { turnId });
        break;
      }
      case 'fork-current-thread': {
        const thread = getActiveThread(state);
        if (!thread) break;
        await executeForkThread(thread.id);
        break;
      }
      case 'toggle-show-archived':
        state.showArchived = !state.showArchived;
        store.notify(true);
        break;
      case 'toggle-diff':
        resetSubagentInspector();
        state.rightPanelUserToggled = true;
        state.rightPanelOpen = !state.rightPanelOpen;
        state.rightPanelTab = 'diff';
        store.notify(true);
        if (state.rightPanelOpen && state.activeThreadId) {
          refreshThreadDiff(state.activeThreadId);
        }
        break;
      case 'close-diff':
        resetSubagentInspector();
        state.rightPanelUserToggled = true;
        state.rightPanelOpen = false;
        store.notify(true);
        break;
      case 'refresh-diff':
        refreshThreadDiff();
        break;
      case 'select-diff-file': {
        const filePath = actionEl.getAttribute('data-file-path') || '';
        state.diff.selectedFilePath = filePath;
        if (filePath) {
          state.diff.collapsedFiles = {
            ...(state.diff.collapsedFiles || {}),
            [filePath]: false,
          };
        }
        store.notify(true);
        requestAnimationFrame(() => {
          const targetHeader = els.diffDrawer.querySelector(`[data-diff-file="${CSS.escape(filePath)}"]`);
          targetHeader?.scrollIntoView({ block: 'start', behavior: 'smooth' });
        });
        break;
      }
      case 'set-diff-view-mode': {
        const mode = actionEl.getAttribute('data-mode') === 'split' ? 'split' : 'unified';
        if (state.diff.viewMode !== mode) {
          state.diff.viewMode = mode;
          try {
            global.localStorage?.setItem('codex_deck_diff_view_mode', mode);
          } catch {
            // ignore storage errors
          }
          store.notify(true);
        }
        break;
      }
      case 'toggle-diff-tree': {
        const nextTreeOpen = state.diff.treeOpen === false;
        state.diff.treeOpen = nextTreeOpen;
        try {
          global.localStorage?.setItem('codex_deck_diff_tree', nextTreeOpen ? '1' : '0');
        } catch {
          // ignore storage errors
        }
        store.notify(true);
        break;
      }
      case 'toggle-diff-dir': {
        const dirPath = actionEl.getAttribute('data-dir-path') || '';
        if (!dirPath) break;
        const prevCollapsed = Boolean(state.diff.collapsedDirs?.[dirPath]);
        state.diff.collapsedDirs = {
          ...(state.diff.collapsedDirs || {}),
          [dirPath]: !prevCollapsed,
        };
        store.notify(true);
        break;
      }
      case 'toggle-diff-wrap': {
        const nextWrap = !state.diff.wrapLines;
        state.diff.wrapLines = nextWrap;
        try {
          global.localStorage?.setItem('codex_deck_diff_wrap', nextWrap ? '1' : '0');
        } catch {
          // ignore storage errors
        }
        store.notify(true);
        break;
      }
      case 'toggle-diff-file': {
        const filePath = actionEl.getAttribute('data-file-path') || '';
        if (!filePath) break;
        const card = actionEl.closest('[data-diff-file]');
        const curCollapsed = card
          ? card.classList.contains('is-collapsed')
          : Boolean(state.diff.collapsedFiles?.[filePath]);
        state.diff.collapsedFiles = {
          ...(state.diff.collapsedFiles || {}),
          [filePath]: !curCollapsed,
        };
        store.notify(true);
        break;
      }
      case 'worktree-merge':
        handleWorktreeAction('merge');
        break;
      case 'worktree-patch':
        handleWorktreeAction('patch');
        break;
      case 'worktree-cleanup':
        handleWorktreeAction('cleanup');
        break;
      case 'copy-patch':
        if (state.patchModal) {
          await copyText(state.patchModal.patch, 'Patch 已复制到剪贴板');
          flashCopyFeedback(actionEl);
        }
        break;
      case 'download-patch':
        if (state.patchModal) {
          const blob = new Blob([state.patchModal.patch], { type: 'text/x-diff;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${(state.patchModal.branch || 'codex-deck').replace(/[^\w.-]+/g, '_')}.patch`;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
        }
        break;
      case 'copy-resume': {
        const thread = getActiveThread(state);
        if (thread?.providerThreadId) {
          const id = /\s/.test(thread.providerThreadId)
            ? `"${thread.providerThreadId}"`
            : thread.providerThreadId;
          await copyText(`codex resume ${id}`, '已复制终端恢复命令');
        }
        break;
      }
      case 'copy-summary': {
        const summary = buildThreadSummaryText(state);
        if (summary) {
          await copyText(summary, '已复制对话摘要');
        }
        break;
      }
      case 'send-prompt':
        handleSendComposer();
        break;
      case 'queue-prompt':
        void handleQueueComposer();
        break;
      case 'edit-queued-turn':
        void handleEditQueuedTurn(actionEl.getAttribute('data-queue-id') || '');
        break;
      case 'steer-queued-turn':
        void handleSteerQueuedTurn(actionEl.getAttribute('data-queue-id') || '');
        break;
      case 'remove-queued-turn':
        void handleRemoveQueuedTurn(actionEl.getAttribute('data-queue-id') || '');
        break;
      case 'open-file-preview': {
        ev.stopPropagation();
        const filePath = actionEl.getAttribute('data-file-path') || '';
        if (filePath) {
          void openFileSource(filePath, { preferBuiltIn: true });
        }
        break;
      }
      case 'preview-open-host': {
        const absPath = state.filePreview?.data?.path || '';
        if (absPath && typeof global.sidecar?.openFile === 'function') {
          try {
            const res = await global.sidecar.openFile(absPath);
            if (res?.opened) {
              showToast(`已在 Antigravity 打开: ${state.filePreview?.data?.name || absPath}`, 'success');
            } else {
              showToast(res?.reason || '宿主未打开该文件', 'error');
            }
          } catch (err) {
            showToast(err?.message || '宿主打开文件失败', 'error');
          }
        }
        break;
      }
      case 'preview-copy-path': {
        const p = state.filePreview?.data?.path || state.filePreview?.requestedPath || '';
        if (p) await copyText(p, `已复制路径: ${p}`);
        break;
      }
      case 'preview-copy-code': {
        const code = state.filePreview?.data?.content;
        if (typeof code === 'string') {
          await copyText(code, '已复制源码');
        }
        break;
      }
      case 'close-file-preview':
        state.filePreview = createEmptyFilePreview();
        if (state.rightPanelTab === 'preview') {
          state.rightPanelTab = prevRightPanelTab === 'diff' ? 'diff' : 'side';
        }
        lastSig.diff = '';
        store.notify(true);
        break;
      case 'toggle-notify-sound': {
        const next = !state.notifySound;
        store.setNotifySound(next);
        showToast(next ? '已开启完成提醒音' : '已静音完成提醒', 'info');
        break;
      }
      case 'jump-toast-thread': {
        const targetThreadId = actionEl.getAttribute('data-thread-id') || '';
        state.toast = null;
        if (toastTimer) {
          clearTimeout(toastTimer);
          toastTimer = null;
        }
        renderToast(state);
        if (targetThreadId) {
          void selectThread(targetThreadId);
        }
        break;
      }
      case 'abort-turn':
        handleAbortActiveTurn();
        break;
      case 'approve-allow':
        handleApprovalDecision(actionEl.getAttribute('data-approval-id'), 'allow');
        break;
      case 'approve-deny':
        handleApprovalDecision(actionEl.getAttribute('data-approval-id'), 'deny');
        break;
      case 'select-question-option': {
        const approvalId = actionEl.getAttribute('data-approval-id');
        const qId = actionEl.getAttribute('data-question-id');
        const optLabel = actionEl.getAttribute('data-option-label') || '';
        if (!approvalId || !qId) break;
        const draft = getOrCreateInputDraft(approvalId);
        draft.answers[qId] = { selected: optLabel, custom: '' };
        const qItem = actionEl.closest('.question-item');
        if (qItem) {
          qItem.querySelectorAll('.question-option-btn').forEach((btn) => {
            btn.classList.toggle('is-selected', btn === actionEl);
          });
          const customInput = qItem.querySelector('[data-question-input="1"]');
          if (customInput instanceof HTMLInputElement) {
            customInput.value = '';
          }
        }
        break;
      }
      case 'submit-user-input':
        handleSubmitUserInput(actionEl.getAttribute('data-approval-id'));
        break;
      case 'cancel-user-input':
        handleApprovalDecision(actionEl.getAttribute('data-approval-id'), 'deny');
        break;
      case 'submit-elicitation':
        handleSubmitElicitation(actionEl.getAttribute('data-approval-id'));
        break;
      case 'cancel-elicitation':
        handleApprovalDecision(actionEl.getAttribute('data-approval-id'), 'deny');
        break;
      case 'answer-quick-question': {
        if (actionEl.disabled) break;
        const ans = actionEl.getAttribute('data-answer') || '';
        if (!ans) break;
        const row = actionEl.closest('.agent-question-chips');
        const siblings = row ? Array.from(row.querySelectorAll('button.chip-btn')) : [actionEl];
        siblings.forEach((btn) => {
          btn.classList.remove('is-selected');
          btn.disabled = true;
        });
        actionEl.classList.add('is-selected');
        handleSendComposer({ overridePrompt: ans, fromQuickReply: true }).then((ok) => {
          siblings.forEach((btn) => {
            btn.disabled = false;
          });
          if (!ok) {
            actionEl.classList.remove('is-selected');
          }
        });
        break;
      }
      case 'quick-fill-onboard': {
        const input = els.chatContent.querySelector('#onboard-root-path');
        if (input) {
          input.value = actionEl.getAttribute('data-path') || '';
          input.focus();
        }
        break;
      }
      case 'quick-fill-modal': {
        const input = els.modalLayer.querySelector('#modal-project-path');
        if (input) {
          input.value = actionEl.getAttribute('data-path') || '';
          input.focus();
        }
        break;
      }
      case 'fill-prompt': {
        els.composerInput.value = actionEl.getAttribute('data-prompt') || '';
        autoResizeTextarea();
        els.composerInput.focus();
        break;
      }
      default:
        break;
    }
  });

  // Track interactive question & elicitation form inputs without losing focus
  on(els.approvalDock, 'input', (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLInputElement)) return;
    const approvalId = target.getAttribute('data-approval-id');
    if (!approvalId) return;
    if (target.getAttribute('data-question-input') === '1') {
      const qId = target.getAttribute('data-question-id');
      if (!qId) return;
      const draft = getOrCreateInputDraft(approvalId);
      const prev = draft.answers[qId] || { selected: '', custom: '' };
      draft.answers[qId] = { selected: target.value.trim() ? '' : prev.selected, custom: target.value };
      const qItem = target.closest('.question-item');
      if (qItem && target.value.trim()) {
        qItem.querySelectorAll('.question-option-btn.is-selected').forEach((btn) => {
          btn.classList.remove('is-selected');
        });
      }
    } else if (target.getAttribute('data-elicitation-input') === '1') {
      const fieldKey = target.getAttribute('data-field-key');
      if (!fieldKey) return;
      const draft = getOrCreateInputDraft(approvalId);
      draft.form[fieldKey] = target.type === 'checkbox' ? target.checked : target.value;
    }
  });

  on(els.approvalDock, 'change', (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLInputElement) || target.type !== 'checkbox') return;
    if (target.getAttribute('data-elicitation-input') !== '1') return;
    const approvalId = target.getAttribute('data-approval-id');
    const fieldKey = target.getAttribute('data-field-key');
    if (!approvalId || !fieldKey) return;
    const draft = getOrCreateInputDraft(approvalId);
    draft.form[fieldKey] = target.checked;
  });

  on(els.approvalDock, 'keydown', (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLInputElement) || ev.key !== 'Enter' || ev.isComposing) return;
    const approvalId = target.getAttribute('data-approval-id');
    if (!approvalId) return;
    if (target.getAttribute('data-question-input') === '1') {
      ev.preventDefault();
      handleSubmitUserInput(approvalId);
    } else if (target.getAttribute('data-elicitation-input') === '1') {
      ev.preventDefault();
      handleSubmitElicitation(approvalId);
    }
  });

  // Double-click thread item in sidebar to inline rename
  on(els.sidebar, 'dblclick', (ev) => {
    const rawTarget = ev.target;
    const target = rawTarget instanceof Element ? rawTarget : rawTarget?.parentElement;
    if (!target) return;
    const item = target.closest('[data-thread-id]');
    if (!item || target.closest('.thread-row-actions')) return;
    const tid = item.getAttribute('data-thread-id');
    if (tid) {
      store.getState().editingThreadId = tid;
      store.notify(true);
    }
  });

  // Live filtering for sidebar search (preserves input focus)
  on(els.sidebar, 'input', (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLInputElement) || target.id !== 'sidebar-search-input') return;
    sidebarSearchQuery = target.value;
    updateSidebarScrollOnly(store.getState());
  });

  // Inline rename input save/cancel and sidebar search Escape
  on(els.sidebar, 'keydown', (ev) => {
    const target = ev.target;
    if (target instanceof HTMLInputElement && target.id === 'sidebar-search-input') {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        sidebarSearchQuery = '';
        target.value = '';
        updateSidebarScrollOnly(store.getState());
        target.blur();
      }
      return;
    }
    if (!(target instanceof HTMLInputElement) || !target.classList.contains('thread-rename-input')) return;
    const tid = target.getAttribute('data-rename-thread-id');
    if (ev.key === 'Enter') {
      ev.preventDefault();
      handleSaveInlineRename(tid, target.value);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      store.getState().editingThreadId = null;
      store.notify(true);
    }
  });

  on(els.sidebar, 'focusout', (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLInputElement) || !target.classList.contains('thread-rename-input')) return;
    const tid = target.getAttribute('data-rename-thread-id');
    if (store.getState().editingThreadId !== tid) return;
    const nextValue = target.value;
    setTimeout(() => {
      handleSaveInlineRename(tid, nextValue);
    }, 100);
  });

  // Onboarding and Modal form submit
  on(rootEl, 'submit', (ev) => {
    const form = ev.target;
    if (!(form instanceof HTMLFormElement)) return;

    if (form.id === 'onboard-project-form') {
      ev.preventDefault();
      handleAddProjectSubmit(
        form.querySelector('#onboard-root-path')?.value,
        form.querySelector('#onboard-name')?.value,
        form.querySelector('#onboard-error'),
        form.querySelector('#onboard-submit'),
      );
    } else if (form.id === 'modal-add-project-form') {
      ev.preventDefault();
      handleAddProjectSubmit(
        form.querySelector('#modal-project-path')?.value,
        form.querySelector('#modal-project-name')?.value,
        form.querySelector('#modal-project-error'),
        form.querySelector('#modal-project-submit'),
      );
    } else if (form.id === 'modal-goal-form') {
      ev.preventDefault();
      void handleSaveGoal();
    }
  });

  // Live filtering and draft tracking inside Goal & CLI Settings modals (preserves input focus)
  on(els.modalLayer, 'input', (ev) => {
    const target = ev.target;
    if (target instanceof HTMLInputElement && target.id === 'cli-feature-search') {
      cliSettingsModal.search = target.value;
      updateCliFeatureListDom(store.getState());
    } else if (target instanceof HTMLTextAreaElement && target.id === 'goal-objective-input' && goalModal) {
      goalModal.objective = target.value;
    } else if (target instanceof HTMLInputElement && target.id === 'goal-budget-input' && goalModal) {
      goalModal.tokenBudget = target.value;
    }
  });

  // Global keyboard shortcuts (F2 rename, Escape close overlays)
  on(window, 'keydown', (ev) => {
    const state = store.getState();

    if (ev.key === 'Escape') {
      if (slashMenu.open) {
        closeSlashMenu();
      } else if (state.openDropdown) {
        state.openDropdown = null;
        store.notify(true);
      } else if (
        state.addProjectModalOpen
        || state.deleteThreadTarget
        || restartConfirmOpen
        || revertTurnTarget
        || goalModal
        || cliSettingsModal.open
        || state.patchModal
        || archiveModalOpen
        || infoModal
      ) {
        state.addProjectModalOpen = false;
        state.deleteThreadTarget = null;
        restartConfirmOpen = false;
        revertTurnTarget = null;
        goalModal = null;
        cliSettingsModal.open = false;
        state.patchModal = null;
        archiveModalOpen = false;
        infoModal = null;
        store.notify(true);
      } else if (state.sidebarOpen) {
        state.sidebarOpen = false;
        store.notify(true);
      }
      return;
    }

    if (ev.key === 'F2') {
      const activeEl = document.activeElement;
      if (activeEl && (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT')) {
        return;
      }
      const focusedThread = activeEl instanceof HTMLElement
        ? activeEl.closest('[data-thread-id]')?.getAttribute('data-thread-id')
        : null;
      const targetId = focusedThread || state.activeThreadId;
      if (targetId) {
        ev.preventDefault();
        state.editingThreadId = targetId;
        store.notify(true);
      }
    }
  });

  // Right-click file chip to copy path cleanly
  on(rootEl, 'contextmenu', (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    const chip = target?.closest('.md-file-chip[data-copy-path], .user-attachment-pill[data-copy-path]');
    if (!chip) return;
    const copyPath = chip.getAttribute('data-copy-path') || '';
    if (!copyPath) return;
    ev.preventDefault();
    void copyText(copyPath, `已复制路径: ${copyPath}`);
  });

  // Close modal when clicking backdrop
  on(els.modalLayer, 'click', (ev) => {
    if (ev.target === els.modalLayer) {
      const state = store.getState();
      state.addProjectModalOpen = false;
      state.deleteThreadTarget = null;
      restartConfirmOpen = false;
      revertTurnTarget = null;
      goalModal = null;
      cliSettingsModal.open = false;
      state.patchModal = null;
      archiveModalOpen = false;
      infoModal = null;
      store.notify(true);
    }
  });
}

// =========================================================================
// Boot
// =========================================================================

function startSseStream() {
  if (sseClient) {
    sseClient.close();
    sseClient = null;
  }
  sseClient = connectEventStream({
    onStatusChange(status) {
      store.setSseStatus(status);
    },
    onEvent(eventName, payload) {
      let prevTurn = null;
      let prevThreadStatus = '';
      if (eventName === 'turn_updated' && payload?.threadId) {
        const curState = store.getState();
        const turns = curState.turnsByThread.get(payload.threadId);
        if (Array.isArray(turns) && payload.turnId) {
          const found = turns.find((t) => t.id === payload.turnId);
          if (found) prevTurn = { status: found.status, startedAt: found.startedAt };
        }
        const th = curState.threads.find((t) => t.id === payload.threadId);
        prevThreadStatus = th?.status || '';
      }

      store.applySseEvent(eventName, payload);

      if (eventName === 'turn_updated') {
        handleTurnCompletionNotification(payload, prevTurn, prevThreadStatus);
        const state = store.getState();
        if (
          payload?.threadId === state.activeThreadId
          && (payload?.status === 'completed' || payload?.status === 'aborted' || payload?.status === 'failed')
        ) {
          refreshThreadDiff(state.activeThreadId, { silent: true });
        }
      }
    },
    onReconnect() {
      runBootstrap();
    },
  });
}

async function init() {
  const refreshSnapshot = consumeRestartSnapshot();
  if (refreshSnapshot) {
    const state = store.getState();
    if (refreshSnapshot.activeProjectId) {
      state.activeProjectId = refreshSnapshot.activeProjectId;
    }
    if (refreshSnapshot.activeThreadId) {
      state.activeThreadId = refreshSnapshot.activeThreadId;
    }
    if (typeof refreshSnapshot.sidebarCollapsed === 'boolean') {
      state.sidebarCollapsed = refreshSnapshot.sidebarCollapsed;
    }
    if (typeof refreshSnapshot.rightPanelOpen === 'boolean') {
      state.rightPanelOpen = refreshSnapshot.rightPanelOpen;
    }
    if (typeof refreshSnapshot.rightPanelUserToggled === 'boolean') {
      state.rightPanelUserToggled = refreshSnapshot.rightPanelUserToggled;
    }
    if (refreshSnapshot.rightPanelTab === 'side' || refreshSnapshot.rightPanelTab === 'diff') {
      state.rightPanelTab = refreshSnapshot.rightPanelTab;
    } else if (refreshSnapshot.rightPanelTab === 'status') {
      state.rightPanelTab = 'side';
    }
  }

  mountShell();
  store.subscribe(renderAll);
  renderAll(store.getState());

  if (global.sidecar && typeof global.sidecar.getWorkspaceUris === 'function') {
    global.sidecar.getWorkspaceUris().then(updateHostWorkspaceUris).catch(() => {});
  }
  if (global.sidecar && typeof global.sidecar.onWorkspaceChange === 'function') {
    const unsub = global.sidecar.onWorkspaceChange(updateHostWorkspaceUris);
    if (typeof unsub === 'function') {
      workspaceUnsub = unsub;
    }
  }

  const bootstrapOk = await runBootstrap();
  if (refreshSnapshot && bootstrapOk) {
    const state = store.getState();
    if (state.rightPanelOpen && state.rightPanelTab === 'side') {
      void loadSideChat(state.activeThreadId);
    }
    showToast(refreshSnapshot.toastMessage || 'Codex Deck 已重启并加载最新版本', 'success');
  }

  // Resync if webview resumes from hidden/suspended state
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      try {
        document.title = 'Codex Deck';
      } catch {}
      runBootstrap();
      if (store.getState().sseStatus === 'reconnecting') {
        sseClient?.forceReconnect();
      }
    }
  }, { signal: appAbortController.signal });
}

global.CodexDeck = Object.assign(global.CodexDeck || {}, {
  __teardown: teardownApp,
});

init().catch((err) => {
  const splash = document.getElementById('boot-splash') || rootEl;
  if (splash) {
    splash.textContent = `Codex Deck 初始化失败：${err?.message || String(err)}`;
  }
});
})(typeof window !== 'undefined' ? window : globalThis);
