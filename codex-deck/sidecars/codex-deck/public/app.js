((global) => {
  'use strict';

  const {
    api,
    ApiError,
    connectEventStream,
    escapeHtml,
    sanitizeHttpUrl,
    renderDiffDrawerHtml,
    canUseWorktree,
    createAppStore,
    createEmptyDiffState,
    getActivePendingApprovals,
    getActiveProject,
    getActiveThread,
    getActiveTurns,
    getPendingCountForThread,
    getSideChatKey,
    getActiveSideChatGroup,
    getActiveSideChat,
    hasAnyRunningSideChat,
    getThreadTelemetry,
    getReasoningEffortOptionsForModel,
    getSupportedEffortsForModel,
    getEffectiveDefaultServiceTier,
    // views/ui-helpers.js
    ICONS,
    getSafePreviewUrl,
    flashCopyFeedback,
    playCompletionChime,
    formatWorkDuration,
    formatCompactionTokenDelta,
    renderApprovalCardHtml,
    renderFilePreviewHtml,
    // views/chat-view.js
    extractTurnReplyText,
    getTurnRailPreview,
    renderTurnRailHtml,
    renderOnboardHtml,
    renderDraftHeroHtml,
    renderTurnInnerHtml,
    // views/sidebar-view.js
    buildSidebarChromeHtml,
    buildSidebarBodyHtml,
    renderSidebarFooterHtml,
    renderGlobalStatusBarHtml,
    // views/composer-view.js
    renderSlashMenuHtml,
    renderMentionMenuHtml,
    renderComposerAttachmentsHtml,
    renderComposerContextStripHtml,
    renderComposerControlsHtml,
    renderComposerQueueTrayHtml,
    renderComposerActionsHtml,
    // views/drawer-view.js
    renderSideChatMessagesHtml,
    renderSubagentInspectorHtml,
    renderSideChatTabsHtml,
    renderSideChatControlsHtml,
    renderSideChatCtxText,
    renderSideChatShellHtml,
    renderRightDrawerHeaderHtml,
    renderOverviewFloatHtml,
    // views/modals-view.js
    renderCliFeatureRowsHtml,
    renderGoalBannerHtml,
    renderDiagnosticBannerHtml,
    renderAddProjectModalHtml,
    renderDeleteThreadModalHtml,
    renderRestartConfirmModalHtml,
    renderRevertTurnModalHtml,
    renderGoalModalHtml,
    renderCliSettingsModalHtml,
    renderPatchModalHtml,
    renderArchiveModalHtml,
    renderInfoModalHtml,
  } = global.CodexDeck;

const store = createAppStore();
const rootEl = document.getElementById('app');

let els = null;
let sseClient = null;
let toastTimer = null;
let chatRenderRaf = null;
let turnRailScrollRaf = null;
let turnFlashTimer = null;
let compactionElapsedTimer = null;
let activeTurnRailId = '';
let autoScrollEnabled = true;
let isRestarting = false;
let restartConfirmOpen = false;
let appAbortController = new AbortController();
let layoutObserver = null;
let workspaceUnsub = null;
let prevRightPanelOpenForOverview = false;
let isMainPaneCompact = false;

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
  const html = renderSlashMenuHtml(slashMenu);
  if (!html) {
    els.slashMenu.classList.add('hidden');
    els.slashMenu.innerHTML = '';
    return;
  }
  els.slashMenu.innerHTML = html;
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
      await executeCompactThread(thread?.id);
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
  floatingLeftControls: '',
  diagnostic: '',
  goalBanner: '',
  turnRail: '',
  overviewFloat: '',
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
  const html = renderComposerAttachmentsHtml(state);
  if (!html) {
    els.composerAttachments.classList.add('hidden');
    els.composerAttachments.innerHTML = '';
    return;
  }
  els.composerAttachments.classList.remove('hidden');
  els.composerAttachments.innerHTML = html;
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
  const html = renderMentionMenuHtml(mentionMenu);
  if (!html) {
    els.mentionMenu.classList.add('hidden');
    els.mentionMenu.innerHTML = '';
    return;
  }
  els.mentionMenu.classList.remove('hidden');
  els.mentionMenu.innerHTML = html;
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
        <div id="floating-left-controls" class="floating-left-controls hidden"></div>
        <div id="diagnostic-banner" class="diagnostic-banner hidden"></div>
        <div id="goal-banner" class="goal-banner hidden"></div>
        <div id="chat-stage" class="chat-stage">
          <div class="chat-main-col">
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
          <aside id="overview-float" class="overview-float-slot hidden" aria-label="会话概览浮窗"></aside>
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
    mainPane: rootEl.querySelector('.main-pane'),
    floatingLeftControls: document.getElementById('floating-left-controls'),
    diagnostic: document.getElementById('diagnostic-banner'),
    goalBanner: document.getElementById('goal-banner'),
    chatStage: document.getElementById('chat-stage'),
    chatScroll: document.getElementById('chat-scroll'),
    chatContent: document.getElementById('chat-content'),
    turnRail: document.getElementById('turn-rail'),
    overviewFloat: document.getElementById('overview-float'),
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
  const updateMainPaneCompact = (measuredWidth) => {
    const w = measuredWidth || els.mainPane?.clientWidth || rootEl.clientWidth || window.innerWidth;
    const nextCompact = w < 880;
    if (nextCompact !== isMainPaneCompact) {
      isMainPaneCompact = nextCompact;
      const state = store.getState();
      if (!nextCompact && state.overviewOverlayOpen) {
        state.overviewOverlayOpen = false;
      }
      renderOverviewFloat(state);
    }
  };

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
    updateMainPaneCompact();
  };

  applyWidth(rootEl.clientWidth || window.innerWidth);
  if (layoutObserver) {
    layoutObserver.disconnect();
    layoutObserver = null;
  }
  if (typeof ResizeObserver !== 'undefined') {
    layoutObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === els.mainPane) {
          updateMainPaneCompact(entry.contentRect.width);
        } else {
          applyWidth(entry.contentRect.width);
        }
      }
    });
    layoutObserver.observe(rootEl);
    if (els.mainPane) {
      layoutObserver.observe(els.mainPane);
    }
  } else {
    window.addEventListener('resize', () => applyWidth(window.innerWidth), {
      signal: appAbortController.signal,
    });
  }
}

function formatCompactionElapsedLabel(startedAt) {
  const startMs = Number(startedAt || 0);
  if (!Number.isFinite(startMs) || startMs <= 0) return '已用 0 秒';
  const elapsedMs = Math.max(0, Date.now() - startMs);
  if (elapsedMs < 1000) return '已用 0 秒';
  const label = formatWorkDuration(elapsedMs);
  return label && label !== '不到 1 秒' ? `已用 ${label}` : '已用 0 秒';
}

function updateCompactionElapsedNodes() {
  const nodes = els?.chatContent?.querySelectorAll('.compaction-elapsed[data-compaction-started]');
  if (!nodes || nodes.length === 0) return 0;
  nodes.forEach((node) => {
    const started = Number(node.getAttribute('data-compaction-started') || 0);
    node.textContent = formatCompactionElapsedLabel(started);
  });
  return nodes.length;
}

function syncCompactionElapsedTimer() {
  const count = updateCompactionElapsedNodes();
  if (count > 0) {
    if (compactionElapsedTimer === null) {
      compactionElapsedTimer = setInterval(() => {
        if (updateCompactionElapsedNodes() === 0) {
          clearInterval(compactionElapsedTimer);
          compactionElapsedTimer = null;
        }
      }, 1000);
    }
  } else if (compactionElapsedTimer !== null) {
    clearInterval(compactionElapsedTimer);
    compactionElapsedTimer = null;
  }
}

function handleTurnCompletionNotification(payload, prevTurn, prevThreadStatus) {
  if (!payload?.threadId) return;
  const newStatus = payload.status;
  const isCompaction = payload?.kind === 'compaction' || prevTurn?.kind === 'compaction';
  if (isCompaction) {
    if (newStatus !== 'completed' && newStatus !== 'failed' && newStatus !== 'aborted') return;
  } else if (newStatus !== 'completed' && newStatus !== 'failed') {
    return;
  }
  const wasActiveTurn = prevTurn
    ? (prevTurn.status === 'running' || prevTurn.status === 'waiting_approval')
    : (prevThreadStatus === 'running' || prevThreadStatus === 'waiting_approval');
  if (!wasActiveTurn) return;

  const state = store.getState();
  const thread = state.threads.find((t) => t.id === payload.threadId);
  const title = thread?.title || '对话任务';
  const startedAt = Number(payload.startedAt || payload.compaction?.startedAt || prevTurn?.startedAt || 0);
  const finishedAt = Number(payload.finishedAt || payload.compaction?.finishedAt || Date.now());
  const elapsedMs = startedAt > 0 && finishedAt >= startedAt ? (finishedAt - startedAt) : 0;
  const isBackground = payload.threadId !== state.activeThreadId;
  const isLong = elapsedMs >= 15000;
  const isHidden = typeof document !== 'undefined' && document.hidden;
  const isError = newStatus === 'failed';

  if (isCompaction) {
    const jumpOpts = isBackground ? { jumpThreadId: payload.threadId } : null;
    if (newStatus === 'completed') {
      const beforeTok = payload.compaction?.beforeTokens ?? prevTurn?.compaction?.beforeTokens;
      const afterTok = payload.compaction?.afterTokens ?? payload.usage?.lastTotalTokens ?? prevTurn?.compaction?.afterTokens;
      const deltaText = formatCompactionTokenDelta(beforeTok, afterTok);
      const durationLabel = elapsedMs > 0 ? formatWorkDuration(elapsedMs) : '';
      const suffix = deltaText
        ? `：${deltaText}`
        : (durationLabel ? `（用时 ${durationLabel}）` : '');
      if (isBackground) store.markThreadUnreadDone(payload.threadId, newStatus);
      showToast(`上下文压缩完成${suffix}`, 'success', jumpOpts);
      if (isBackground || isLong || isHidden) {
        playCompletionChime(false, state.notifySound);
      }
    } else if (newStatus === 'failed') {
      if (isBackground) store.markThreadUnreadDone(payload.threadId, newStatus);
      showToast(`上下文压缩失败：${payload.error || payload.compaction?.error || '请查看对话详情'}`, 'error', jumpOpts);
      playCompletionChime(true, state.notifySound);
    } else {
      showToast('已中止上下文压缩', 'info', jumpOpts);
    }
    return;
  }

  if (isBackground) {
    store.markThreadUnreadDone(payload.threadId, newStatus);
    showToast(
      `${isError ? '后台任务失败' : '后台任务已完成'}：${title}`,
      isError ? 'error' : 'success',
      { jumpThreadId: payload.threadId },
    );
    playCompletionChime(isError, state.notifySound);
  } else if (isLong || isHidden) {
    playCompletionChime(isError, state.notifySound);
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
  const durationMs = (jumpThreadId || type === 'error') ? 4500 : 2400;
  toastTimer = setTimeout(() => {
    state.toast = null;
    renderToast(store.getState());
  }, durationMs);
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

async function executeCompactThread(threadId) {
  const state = store.getState();
  state.openDropdown = null;
  const targetId = threadId || state.activeThreadId;
  const thread = targetId ? state.threads.find((t) => t.id === targetId) : null;
  if (!thread) {
    showToast('当前还没有可压缩的对话', 'error');
    return false;
  }
  if (thread.status === 'running' || thread.status === 'waiting_approval' || thread.compacting) {
    showToast('当前正在执行或压缩上下文，请稍候完成后再试', 'info');
    return false;
  }
  try {
    const res = await api.compactThread(thread.id);
    if (res?.turn) {
      store.upsertTurn(thread.id, res.turn);
    }
    const latestTurnAfter = (store.getState().turnsByThread.get(thread.id) || [])
      .find((t) => t.id === (res?.turn?.id || res?.turnId));
    const alreadySettled = Boolean(
      latestTurnAfter && ['completed', 'aborted', 'failed'].includes(latestTurnAfter.status)
    );
    if (res?.thread && !alreadySettled) {
      store.upsertThread(res.thread);
    }
    autoScrollEnabled = true;
    store.notify(true);
    scrollToBottom(true);
    if (!alreadySettled) {
      showToast('正在压缩对话上下文...', 'info');
    }
    return true;
  } catch (err) {
    showToast(err?.message || '压缩上下文失败', 'error');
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
  if (compactionElapsedTimer !== null) {
    clearInterval(compactionElapsedTimer);
    compactionElapsedTimer = null;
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
  lastSig.sidebarFooter = '';
  lastSig.globalStatusBar = '';
  lastSig.modal = '';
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
        const moduleName = item.name || item.file;
        if (moduleName) {
          script.setAttribute('data-module', String(moduleName));
        }
        script.textContent = item.code;
        document.body.appendChild(script);
      }
      return;
    } catch (err) {
      isRestarting = false;
      clearRestartSnapshot();
      lastSig.sidebarFooter = '';
      lastSig.globalStatusBar = '';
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
    lastSig.sidebarFooter = '';
    lastSig.globalStatusBar = '';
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
  renderFloatingLeftControls(state);
  renderDiagnosticBanner(state);
  renderGoalBanner(state);
  syncChatStageEmptyState(state);
  scheduleChatRender(state);
  renderTurnRail(state);
  renderOverviewFloat(state);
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

function ensureSidebarChrome() {
  if (els.sidebarMain.querySelector('.sidebar-scroll')) return;
  els.sidebarMain.innerHTML = buildSidebarChromeHtml();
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
  els.sidebarFooter.innerHTML = renderSidebarFooterHtml(state, { isRestarting });
}

function updateSidebarScrollOnly(state) {
  ensureSidebarChrome();
  syncSidebarChromeState(state);
  const scrollEl = els.sidebarMain.querySelector('.sidebar-scroll');
  if (scrollEl) {
    scrollEl.innerHTML = buildSidebarBodyHtml(state, { sidebarSearchQuery, collapsedProjectIds });
  }
  lastSig.sidebar = computeSidebarSig(state);
}

function computeSidebarSig(state) {
  return JSON.stringify({
    projects: state.projects.map((p) => [p.id, p.name, p.isGitRepo, p.defaultBranch]),
    threads: state.threads.map((t) => [
      t.id, t.projectId, t.title, t.status, t.compacting ? 1 : 0, t.archived, t.workspaceMode, t.worktreeBranch,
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
    scrollEl.innerHTML = buildSidebarBodyHtml(state, { sidebarSearchQuery, collapsedProjectIds });
  }

  if (state.editingThreadId) {
    const renameInput = els.sidebarMain.querySelector('.thread-rename-input');
    if (renameInput) {
      renameInput.focus();
      renameInput.select();
    }
  }
}

function renderFloatingLeftControls(state) {
  if (!els?.floatingLeftControls) return;
  const shouldShow = state.layoutMode === 'narrow' || Boolean(state.sidebarCollapsed);
  if (!shouldShow) {
    els.floatingLeftControls.classList.add('hidden');
    if (lastSig.floatingLeftControls !== 'hidden') {
      els.floatingLeftControls.innerHTML = '';
      lastSig.floatingLeftControls = 'hidden';
    }
    return;
  }

  const isNarrow = state.layoutMode === 'narrow';
  const leftExpanded = isNarrow ? Boolean(state.sidebarOpen) : !state.sidebarCollapsed;
  const hasProjects = Array.isArray(state.projects) && state.projects.length > 0;
  const sig = JSON.stringify({ isNarrow, leftExpanded, hasProjects });
  els.floatingLeftControls.classList.remove('hidden');
  if (sig === lastSig.floatingLeftControls) return;
  lastSig.floatingLeftControls = sig;

  els.floatingLeftControls.innerHTML = `
    <button type="button" class="floating-left-btn" data-action="toggle-left-sidebar" title="${leftExpanded ? '收起左侧边栏' : '展开左侧边栏'}" aria-label="${leftExpanded ? '收起左侧边栏' : '展开左侧边栏'}">${ICONS.panelLeft}</button>
    <span class="floating-left-sep" aria-hidden="true"></span>
    <button type="button" class="floating-left-btn" data-action="new-thread"${hasProjects ? '' : ' disabled'} title="新建对话" aria-label="新建对话">${ICONS.plus}<span>新建</span></button>
  `;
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

  const html = renderGoalBannerHtml(state);
  if (!html) {
    els.goalBanner.classList.add('hidden');
    els.goalBanner.innerHTML = '';
    return;
  }
  els.goalBanner.classList.remove('hidden');
  els.goalBanner.innerHTML = html;
}

function renderDiagnosticBanner(state) {
  const sig = JSON.stringify({
    authError: state.authError,
    codex: state.codex,
    layoutMode: state.layoutMode,
  });
  if (sig === lastSig.diagnostic) return;
  lastSig.diagnostic = sig;

  const html = renderDiagnosticBannerHtml(state);
  els.diagnostic.innerHTML = html;
  els.diagnostic.classList.toggle('hidden', !html);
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
  const turns = (!state.loading && state.projects.length > 0 && thread)
    ? getActiveTurns(state).filter((t) => t && t.kind !== 'compaction')
    : [];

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
  els.turnRail.innerHTML = renderTurnRailHtml(turns, activeTurnRailId);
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
      container.innerHTML = renderOnboardHtml(state, { hostWorkspacePaths, existingInputVal });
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
      container.innerHTML = renderDraftHeroHtml(project);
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

  const threadBusy = thread.status === 'running' || thread.status === 'waiting_approval' || Boolean(thread.compacting);
  let lastUsageTurn = null;
  for (let turnIndex = 0; turnIndex < turns.length; turnIndex += 1) {
    const turn = turns[turnIndex];
    const turnApprovalSig = activeApprovals
      .filter((a) => a.turnId === turn.id || !a.turnId)
      .map((a) => `${a.approvalId}:${state.busyApprovals.has(a.approvalId)}`)
      .join(',');
    const eventCount = Array.isArray(turn.events) ? turn.events.length : 0;
    const lastEventId = eventCount > 0 ? turn.events[eventCount - 1]?.id : '';
    const lastEventLen = eventCount > 0 ? String(turn.events[eventCount - 1]?.text ?? turn.events[eventCount - 1]?.chunk ?? '').length : 0;
    const prevTurn = lastUsageTurn;
    const prevUsageSig = turn.usage?.isCumulative ? JSON.stringify(prevTurn?.usage || null) : '';
    const codexReplySig = `${state.codex?.available ? 1 : 0}:${state.codex?.needsLogin ? 1 : 0}:${state.codex?.supportsSteer ? 1 : 0}`;
    const compactionSig = turn.compaction ? JSON.stringify(turn.compaction) : '';
    const turnSig = `${turn.kind || ''}|${turn.status}|${eventCount}|${lastEventId}|${lastEventLen}|${turn.error || ''}|${compactionSig}|${JSON.stringify(turn.usage || null)}|${prevUsageSig}|${turn.model || thread?.model || ''}|${turn.startedAt || 0}|${turn.finishedAt || 0}|${turnApprovalSig}|${threadBusy ? 1 : 0}|${codexReplySig}|${turnIndex}`;

    let turnNode = turnsStream.querySelector(`[data-turn-id="${CSS.escape(turn.id)}"]`);
    if (turnNode && renderedTurnsMeta.get(turn.id) === turnSig) {
      if (turn.usage) lastUsageTurn = turn;
      continue;
    }

    if (!turnNode) {
      turnNode = document.createElement('article');
      turnNode.className = 'turn-card';
      turnNode.setAttribute('data-turn-id', turn.id);
      turnsStream.appendChild(turnNode);
    }

    turnNode.classList.toggle('is-compaction-turn', turn.kind === 'compaction');
    renderedTurnsMeta.set(turn.id, turnSig);
    turnNode.innerHTML = renderTurnInnerHtml(turn, activeApprovals, state, { threadBusy, turnIndex, prevTurn });
    if (turn.usage) lastUsageTurn = turn;
  }

  if (wasBottom) {
    scrollToBottom(true);
  } else {
    els.scrollBottomBtn.classList.remove('hidden');
  }
  syncCompactionElapsedTimer();
  renderTurnRail(state);
  updateActiveTurnRailItem();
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
      draft: getOrCreateInputDraft(a.approvalId),
    }))
    .join('');
  syncChatStageEmptyState(state);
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

  const isCompacting = Boolean(telemetry?.isCompacting || thread?.compacting);

  const sig = JSON.stringify({
    threadId: thread?.id || null,
    isCompacting,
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

  els.composerContextStrip.innerHTML = renderComposerContextStripHtml(state);
}

function renderComposerControls(state) {
  const thread = getActiveThread(state);
  const currentModel = thread ? (thread.model || 'default') : (state.draft.model || 'default');
  const currentEffort = thread ? (thread.reasoningEffort || '') : (state.draft.reasoningEffort || '');
  const currentServiceTier = thread ? (thread.serviceTier || '') : (state.draft.serviceTier || '');
  const currentReviewer = thread ? (thread.approvalsReviewer || '') : (state.draft.approvalsReviewer || '');
  const currentPermission = thread ? (thread.permissionMode || 'supervised') : (state.draft.permissionMode || 'supervised');
  const codexMode = state.codex?.mode || '';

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
    openDropdown: state.openDropdown && state.openDropdown !== 'project' && state.openDropdown !== 'statusSubagents' && state.openDropdown !== 'statusTokens' && state.openDropdown !== 'threadMore'
      ? state.openDropdown
      : null,
  });

  if (sig === lastSig.controls) return;
  lastSig.controls = sig;

  els.composerControls.innerHTML = renderComposerControlsHtml(state);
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

  const html = renderComposerQueueTrayHtml(state);
  if (!html) {
    els.composerQueueTray.classList.add('hidden');
    els.composerQueueTray.innerHTML = '';
    return;
  }
  els.composerQueueTray.classList.remove('hidden');
  els.composerQueueTray.innerHTML = html;
}

function renderComposerActions(state) {
  const thread = getActiveThread(state);
  const telemetry = thread ? getThreadTelemetry(state) : null;
  const isCompacting = Boolean(telemetry?.isCompacting || thread?.compacting);
  const isRunning = Boolean(thread && (thread.status === 'running' || thread.status === 'waiting_approval' || isCompacting));
  const pendingQuestion = thread ? getActivePendingUserInput(state) : null;
  const hasPendingQuestion = Boolean(pendingQuestion);
  const codexReady = Boolean(state.codex?.available && !state.codex?.needsLogin);
  const supportsSteer = Boolean(state.codex?.supportsSteer);
  const hasProject = state.projects.length > 0;

  const sig = JSON.stringify({ isRunning, isCompacting, hasPendingQuestion, codexReady, supportsSteer, hasProject });
  if (sig === lastSig.actions) return;
  lastSig.actions = sig;

  els.composerInput.disabled = false;
  if (hasPendingQuestion) {
    els.composerInput.placeholder = 'Codex 正在向你提问 — 可在上方选择选项，或直接在此输入回答按 Enter 提交...';
  } else if (isCompacting) {
    els.composerInput.placeholder = '正在压缩对话上下文：可输入后按 Alt+Enter 或点「排队」加入下一轮...';
  } else if (isRunning) {
    els.composerInput.placeholder = supportsSteer
      ? 'Codex 运行中：Enter 插话纠偏，Alt+Enter 排入下一轮队列...'
      : 'Codex 运行中：输入后按 Alt+Enter 或点「排队」加入下一轮...';
  } else {
    els.composerInput.placeholder = hasProject
      ? '向 Codex 发送指令（Enter 发送，Shift+Enter 换行）...'
      : '请先添加本地项目目录...';
  }
  els.composerActions.innerHTML = renderComposerActionsHtml(state, {
    thread,
    isRunning,
    isCompacting,
    hasPendingQuestion,
    codexReady,
    supportsSteer,
    hasProject,
  });
}

function renderOverviewFloat(state) {
  if (!els?.overviewFloat) return;
  const isRightOpen = Boolean(state.rightPanelOpen);
  if (isRightOpen && !prevRightPanelOpenForOverview) {
    state.overviewOverlayOpen = false;
  } else if (!isRightOpen && !isMainPaneCompact && state.overviewOverlayOpen) {
    state.overviewOverlayOpen = false;
  }
  prevRightPanelOpenForOverview = isRightOpen;

  const thread = getActiveThread(state);
  const project = getActiveProject(state);
  const turns = getActiveTurns(state);
  const telemetry = getThreadTelemetry(state);

  if (!thread && turns.length === 0 && telemetry.subagents.length === 0) {
    els.overviewFloat.classList.add('hidden');
    els.overviewFloat.classList.remove('is-expanded', 'is-collapsed', 'is-overlay-slot');
    if (lastSig.overviewFloat !== 'hidden') {
      els.overviewFloat.innerHTML = '';
      lastSig.overviewFloat = 'hidden';
    }
    return;
  }

  const autoCollapsed = isRightOpen || isMainPaneCompact;
  const isOverlay = autoCollapsed && Boolean(state.overviewOverlayOpen);
  const effectiveCollapsed = autoCollapsed ? !isOverlay : Boolean(state.overviewCollapsed);

  els.overviewFloat.classList.remove('hidden');
  els.overviewFloat.classList.toggle('is-collapsed', effectiveCollapsed);
  els.overviewFloat.classList.toggle('is-expanded', !effectiveCollapsed && !isOverlay);
  els.overviewFloat.classList.toggle('is-overlay-slot', isOverlay);

  const sideGroup = getActiveSideChatGroup(state);
  const sideSessions = Array.isArray(sideGroup?.sessions) ? sideGroup.sessions : [];
  const diffSummary = state.diff.threadId === thread?.id ? state.diff.data?.summary : null;
  const queueList = thread?.id && Array.isArray(state.queues?.[thread.id]) ? state.queues[thread.id] : [];
  const queueCount = queueList.length;
  const inspectedSubagentId = isRightOpen && state.rightPanelTab === 'subagent' && subagentInspector.open
    ? subagentInspector.agentThreadId
    : '';
  const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  let latestNormalTurn = null;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i] && turns[i].kind !== 'compaction') {
      latestNormalTurn = turns[i];
      break;
    }
  }
  const planTurn = latestNormalTurn || latestTurn;
  let latestPlanSig = '';
  if (Array.isArray(planTurn?.events)) {
    for (let i = planTurn.events.length - 1; i >= 0; i -= 1) {
      const ev = planTurn.events[i];
      if (ev && ev.type === 'plan_update' && Array.isArray(ev.steps)) {
        const done = ev.steps.filter((s) => {
          const st = String(s?.status || '').toLowerCase();
          return st === 'completed' || st === 'done';
        }).length;
        latestPlanSig = `${done}/${ev.steps.length}`;
        break;
      }
    }
  }

  const moreMenuOpen = state.openDropdown === 'threadMore';
  const hasTurns = turns.length > 0;
  const isCompacting = Boolean(telemetry?.isCompacting || thread?.compacting);

  const sig = JSON.stringify({
    threadId: thread?.id || '',
    threadStatus: thread?.status || '',
    threadCompacting: Boolean(thread?.compacting),
    isCompacting,
    threadCwd: thread?.cwd || '',
    providerThreadId: thread?.providerThreadId || '',
    workspaceMode: thread?.workspaceMode || '',
    worktreeBranch: thread?.worktreeBranch || '',
    project: project ? [project.id, project.rootPath] : null,
    goal: thread?.goal ? [thread.goal.status || '', thread.goal.objective || ''] : null,
    rightPanelOpen: isRightOpen,
    rightPanelTab: state.rightPanelTab,
    overviewCollapsed: Boolean(state.overviewCollapsed),
    overviewOverlayOpen: Boolean(state.overviewOverlayOpen),
    isMainPaneCompact,
    effectiveCollapsed,
    isOverlay,
    moreMenuOpen,
    hasTurns,
    telemetry,
    sideSessions: sideSessions.map((s) => [s?.id || '', s?.title || '', s?.status || '', Array.isArray(s?.turns) ? s.turns.length : 0]),
    diffSummary,
    queueCount,
    inspectedSubagentId,
    latestTurn: latestTurn
      ? [latestTurn.id || '', latestTurn.status || '', latestTurn.durationMs || 0, latestTurn.startedAt || 0, latestTurn.finishedAt || 0, latestPlanSig]
      : null,
  });

  if (sig === lastSig.overviewFloat) return;
  lastSig.overviewFloat = sig;

  els.overviewFloat.innerHTML = renderOverviewFloatHtml({
    state,
    thread,
    project,
    telemetry,
    sideGroup,
    diffSummary,
    queueCount,
    inspectedSubagentId,
    effectiveCollapsed,
    isOverlay,
    moreMenuOpen,
    hasTurns,
  });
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
    threadCompacting: Boolean(thread?.compacting),
    isCompacting: Boolean(telemetry?.isCompacting || thread?.compacting),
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

  els.globalStatusBar.innerHTML = renderGlobalStatusBarHtml(state, {
    thread,
    project,
    telemetry,
    activeApprovals,
    runningThreadsCount,
    inspectedSubagentId,
    showFallbackActions,
    archivedCount,
    branchLabel,
    isRestarting,
  });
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
        existingTabsBar.innerHTML = renderSideChatTabsHtml(sideGroup, sideChat, state, thread);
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

  const sideBodyHtml = renderSideChatShellHtml({
    sideGroup,
    sideChat,
    state,
    thread,
    sideDraftKey,
    draftText: getSideChatDraft(sideKey, sideChat.id),
  });
  const headerHtml = renderRightDrawerHeaderHtml({
    activeTab,
    subagentInspector,
    prevRightPanelTab,
    sideTabCountLabel,
    sideChat,
    telemetry,
    hasFilePreview,
    thread,
    diffLoading: state.diff.loading,
  });

  els.diffDrawer.innerHTML = `
    ${headerHtml}
    <div class="diff-drawer-body ${activeTab === 'side' ? 'is-side-chat-body' : ''}${activeTab === 'preview' ? ' is-file-preview-body' : ''}">
      ${activeTab === 'diff'
        ? renderDiffDrawerHtml({ thread, diffState: state.diff })
        : activeTab === 'preview'
          ? renderFilePreviewHtml(state)
          : activeTab === 'subagent'
            ? renderSubagentInspectorHtml(subagentInspector, state)
            : sideBodyHtml}
    </div>
  `;
}

function updateCliFeatureListDom(state) {
  const listEl = els.modalLayer?.querySelector('#cli-feature-list');
  if (listEl) {
    listEl.innerHTML = renderCliFeatureRowsHtml(state, cliSettingsModal);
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
    els.modalLayer.innerHTML = renderAddProjectModalHtml(state, { folderBrowser, hostWorkspacePaths, prevName });
    return;
  }

  if (state.deleteThreadTarget) {
    els.modalLayer.innerHTML = renderDeleteThreadModalHtml(state.deleteThreadTarget);
    return;
  }

  if (restartConfirmOpen) {
    els.modalLayer.innerHTML = renderRestartConfirmModalHtml();
    return;
  }

  if (revertTurnTarget) {
    els.modalLayer.innerHTML = renderRevertTurnModalHtml(revertTurnTarget);
    return;
  }

  if (goalModal) {
    els.modalLayer.innerHTML = renderGoalModalHtml(state, goalModal);
    return;
  }

  if (cliSettingsModal.open) {
    els.modalLayer.innerHTML = renderCliSettingsModalHtml(state, cliSettingsModal);
    return;
  }

  if (state.patchModal) {
    els.modalLayer.innerHTML = renderPatchModalHtml(state.patchModal);
    return;
  }

  if (archiveModalOpen) {
    const validIds = new Set(archivedThreads.map((t) => t.id));
    for (const id of Array.from(selectedArchiveIds)) {
      if (!validIds.has(id)) selectedArchiveIds.delete(id);
    }
    els.modalLayer.innerHTML = renderArchiveModalHtml(state, { selectedArchiveIds });
    return;
  }

  if (infoModal) {
    els.modalLayer.innerHTML = renderInfoModalHtml(infoModal);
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

    // Close open composer / overview / status bar popover / slash menu when clicking outside
    const stForOutside = store.getState();
    if (
      stForOutside.openDropdown
      && !target.closest('.pill-select-wrap')
      && !target.closest('.overview-more-wrap')
      && !target.closest('.gsb-popover-wrap')
    ) {
      stForOutside.openDropdown = null;
      store.notify(true);
    }
    if (stForOutside.overviewOverlayOpen && !target.closest('#overview-float')) {
      stForOutside.overviewOverlayOpen = false;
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

    if (state.openDropdown === 'threadMore' && actionEl.closest('.overview-more-menu')) {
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
        state.overviewOverlayOpen = false;
        openSubagentInspector({
          agentThreadId: actionEl.getAttribute('data-agent-thread-id') || '',
          label: actionEl.getAttribute('data-agent-label') || '',
          model: actionEl.getAttribute('data-agent-model') || '',
          status: actionEl.getAttribute('data-agent-status') || '',
        });
        break;
      case 'toggle-overview-float': {
        const autoCollapsed = Boolean(state.rightPanelOpen) || isMainPaneCompact;
        if (autoCollapsed) {
          state.overviewOverlayOpen = !state.overviewOverlayOpen;
          if (!state.overviewOverlayOpen && state.openDropdown === 'threadMore') {
            state.openDropdown = null;
          }
          store.notify(true);
        } else {
          const nextCollapsed = !state.overviewCollapsed;
          if (nextCollapsed && state.openDropdown === 'threadMore') {
            state.openDropdown = null;
          }
          store.setOverviewCollapsed(nextCollapsed);
          store.notify(true);
        }
        break;
      }
      case 'open-overview-diff':
        state.overviewOverlayOpen = false;
        resetSubagentInspector();
        state.rightPanelUserToggled = true;
        state.rightPanelOpen = true;
        state.rightPanelTab = 'diff';
        store.notify(true);
        if (state.activeThreadId) {
          refreshThreadDiff(state.activeThreadId);
        }
        break;
      case 'open-overview-side-chat-tab':
        state.overviewOverlayOpen = false;
        openSideChatTab();
        break;
      case 'open-overview-side-chat': {
        const sideChatId = actionEl.getAttribute('data-side-chat-id') || '';
        state.overviewOverlayOpen = false;
        if (sideChatId) {
          handleSelectSideChat(sideChatId);
        }
        openSideChatTab();
        break;
      }
      case 'new-overview-side-chat':
        state.overviewOverlayOpen = false;
        openSideChatTab();
        void handleCreateSideChat();
        break;
      case 'scroll-latest-turn':
        if (els.chatScroll) {
          els.chatScroll.scrollTo({ top: els.chatScroll.scrollHeight, behavior: 'smooth' });
        }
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
      case 'copy-turn-error': {
        const tid = actionEl.getAttribute('data-turn-id');
        const turns = getActiveTurns(state);
        const turn = turns.find((item) => item.id === tid);
        const errorText = String(
          turn?.error || turn?.compaction?.error || actionEl.getAttribute('data-error-text') || ''
        ).trim();
        if (errorText) {
          await copyText(errorText, '已复制完整错误信息');
          flashCopyFeedback(actionEl);
        }
        break;
      }
      case 'copy-error-text': {
        const errorText = String(actionEl.getAttribute('data-error-text') || '').trim();
        if (errorText) {
          await copyText(errorText, '已复制完整错误信息');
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
      case 'compact-current-thread': {
        const thread = getActiveThread(state);
        await executeCompactThread(thread?.id);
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
          if (found) {
            prevTurn = {
              status: found.status,
              startedAt: found.startedAt,
              kind: found.kind,
              compaction: found.compaction || null,
            };
          }
        }
        const th = curState.threads.find((t) => t.id === payload.threadId);
        prevThreadStatus = th?.status || '';
      }

      store.applySseEvent(eventName, payload);

      if (eventName === 'turn_event' && payload?.event?.type === 'compaction_end') {
        const state = store.getState();
        if (payload.threadId === state.activeThreadId) {
          const turns = state.turnsByThread.get(payload.threadId);
          const matchTurn = Array.isArray(turns) && payload.turnId
            ? turns.find((t) => t.id === payload.turnId)
            : null;
          if (!matchTurn || matchTurn.kind !== 'compaction') {
            const failed = payload.event.status === 'failed';
            showToast(
              failed ? '自动压缩上下文失败' : '已自动压缩对话上下文',
              failed ? 'error' : 'success',
            );
          }
        }
      }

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
