/**
 * Pure HTML renderers for the left sidebar and global bottom status bar.
 */
((global) => {
  'use strict';

  const {
    escapeHtml,
    getGoalStatusMeta,
    getActivePendingApprovals,
    getActiveProject,
    getActiveThread,
    getActiveTurns,
    getPendingCountForThread,
    hasAnyRunningSideChat,
    getThreadTelemetry,
    ICONS,
    formatTime,
    formatCompactNumber,
  } = global.CodexDeck;

  function buildSidebarChromeHtml() {
    return `
      <div class="sidebar-header">
        <div class="brand-title">
          ${ICONS.brand}
          <span>Codex Deck</span>
        </div>
        <div class="sidebar-header-actions">
          <button type="button" class="mini-icon-btn" data-action="open-add-project" title="添加本地项目">${ICONS.folder}</button>
          <button type="button" class="btn btn-ghost btn-icon sidebar-collapse-btn" data-action="toggle-left-sidebar" title="收起左侧边栏" aria-label="收起左侧边栏">${ICONS.panelLeft}</button>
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

  function buildSidebarBodyHtml(state, { sidebarSearchQuery = '', collapsedProjectIds = null } = {}) {
    const rawQuery = String(sidebarSearchQuery || '').trim().toLowerCase();
    const isFiltering = rawQuery.length > 0;
    const collapsedSet = collapsedProjectIds instanceof Set ? collapsedProjectIds : new Set();
    const projects = Array.isArray(state?.projects) ? state.projects : [];
    const threads = Array.isArray(state?.threads) ? state.threads : [];

    if (projects.length === 0) {
      return `
        <div class="sidebar-empty">
          <span>尚未添加本地项目</span>
          <button type="button" class="btn btn-primary btn-xs" data-action="open-add-project">+ 添加项目</button>
        </div>
      `;
    }

    const groups = [];
    for (const proj of projects) {
      const allProjThreads = threads.filter(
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
      const isGroupCollapsed = !isFiltering && collapsedSet.has(proj.id);

      let collapsedStatusDotHtml = '';
      if (isGroupCollapsed) {
        const hasPendingApproval = allProjThreads.some(
          (t) => getPendingCountForThread(state, t.id) > 0 || t.status === 'waiting_approval',
        );
        const hasRunning = allProjThreads.some((t) => t.status === 'running' || t.compacting);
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
            const dotStatus = pendingCount > 0 ? 'waiting_approval' : (t.compacting ? 'running' : (t.status || 'idle'));
            const unreadDone = !isActive && state.unreadDoneThreads ? state.unreadDoneThreads[t.id] : '';
            const rowTitle = t.compacting ? `${t.title || '新对话'} · 正在压缩上下文...` : (t.title || '新对话');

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
                title="${escapeHtml(rowTitle)}"
              >
                <span class="thread-status-dot status-${escapeHtml(dotStatus)}"></span>
                <div class="thread-main">
                  <div class="thread-title-row">
                    <span class="thread-title">${escapeHtml(t.title || '新对话')}</span>
                    ${unreadDone ? `<span class="thread-done-dot ${unreadDone === 'failed' ? 'is-fail' : 'is-ok'}" title="${unreadDone === 'failed' ? '后台任务已失败' : '后台任务已完成'}"></span>` : ''}
                    ${pendingCount > 0 ? `<span class="thread-approval-pill">需审批 ${pendingCount}</span>` : ''}
                  </div>
                  <div class="thread-meta-row">
                    ${t.compacting ? '<span class="thread-compacting-label">正在压缩上下文...</span>' : ''}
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

  function renderSidebarFooterHtml(state, { isRestarting = false } = {}) {
    const threads = Array.isArray(state?.threads) ? state.threads : [];
    const archivedCount = threads.filter((t) => t.archived).length;
    return `
      <button type="button" class="sidebar-footer-btn" data-action="open-archive-modal" title="查看已归档对话">${ICONS.archive}<span>归档</span>${archivedCount > 0 ? `<span class="sidebar-footer-badge">${archivedCount}</span>` : ''}</button>
      <button type="button" class="sidebar-footer-btn" data-action="open-cli-settings" title="Codex CLI 设置 (/settings)">${ICONS.settings}<span>设置</span></button>
      <button type="button" class="sidebar-footer-btn${isRestarting ? ' is-restarting' : ''}" data-action="restart-app" ${isRestarting ? 'disabled' : ''} title="重启 Codex Deck 并热加载">${ICONS.refresh}<span>重启</span></button>
    `;
  }

  function renderGlobalStatusBarHtml(state, options = {}) {
    const thread = options.thread !== undefined ? options.thread : getActiveThread(state);
    const project = options.project !== undefined ? options.project : getActiveProject(state);
    const telemetry = options.telemetry || getThreadTelemetry(state);
    const activeApprovals = options.activeApprovals || getActivePendingApprovals(state);
    const threads = Array.isArray(state?.threads) ? state.threads : [];
    const runningThreadsCount = options.runningThreadsCount !== undefined
      ? options.runningThreadsCount
      : threads.filter((t) => t.status === 'running' || t.status === 'waiting_approval').length;
    const inspectedSubagentId = options.inspectedSubagentId || '';
    const isRestarting = Boolean(options.isRestarting);
    const subagentMenuOpen = state?.openDropdown === 'statusSubagents';
    const tokenMenuOpen = state?.openDropdown === 'statusTokens';
    const showFallbackActions = options.showFallbackActions !== undefined
      ? options.showFallbackActions
      : (state?.layoutMode === 'narrow' || state?.sidebarCollapsed);
    const archivedCount = options.archivedCount !== undefined
      ? options.archivedCount
      : threads.filter((t) => t.archived).length;
    const branchLabel = options.branchLabel !== undefined
      ? options.branchLabel
      : ((thread?.workspaceMode === 'worktree' && thread?.worktreeBranch)
        ? thread.worktreeBranch
        : (state?.diff?.threadId === thread?.id && state?.diff?.data?.branch)
          ? state.diff.data.branch
          : (project?.isGitRepo ? (project.defaultBranch || 'Git') : ''));

    const sseLabel = state?.sseStatus === 'connected'
      ? '实时连接正常'
      : state?.sseStatus === 'reconnecting' ? '正在重连' : '连接中';
    const isEngineError = state?.codex && (!state.codex.available || state.codex.needsLogin);
    const sseDotCls = isEngineError
      ? 'is-fail'
      : state?.sseStatus === 'connected'
        ? 'is-ok'
        : state?.sseStatus === 'reconnecting' ? 'is-running' : '';

    const rawVersion = String(state?.codex?.version || '').trim().replace(/^codex(?:-cli)?\s+/i, '');
    const engineLabel = !state?.codex
      ? '检测中...'
      : !state.codex.available
        ? 'Codex 未就绪'
        : state.codex.needsLogin
          ? 'Codex 未登录'
          : `codex-cli ${rawVersion || 'ready'}`;
    const shortMode = !state?.codex?.available || state.codex.needsLogin
      ? ''
      : state.codex.mode === 'exec-fallback'
        ? 'exec'
        : (state.codex.mode || 'app-server');
    const engineFullText = shortMode ? `${engineLabel} · ${shortMode}` : engineLabel;
    const modeDesc = state?.codex?.mode === 'app-server'
      ? 'app-server (完整)'
      : state?.codex?.mode === 'exec-fallback' ? 'exec 兼容模式' : '未连接';
    const capsDesc = state?.codex?.available
      ? `${state.codex.supportsApprovals ? '支持审批' : '无审批'} · ${state.codex.supportsSteer ? '支持插话' : '无插话'}`
      : '';
    const engineTooltip = [
      `${sseLabel} · ${engineLabel}`,
      `模式: ${modeDesc}`,
      capsDesc,
      state?.codex?.binPath ? `路径: ${state.codex.binPath}` : '',
    ].filter(Boolean).join('\n');

    const subagents = Array.isArray(telemetry?.subagents) ? telemetry.subagents : [];
    const runningSubagentCount = subagents.filter((sa) => {
      const st = String(sa.status || '').toLowerCase();
      return st === 'running' || st === 'inprogress' || st === 'in_progress' || st === 'pending';
    }).length;

    const usage = telemetry?.usage || { totalTokens: 0, contextWindow: 0, lastTotalTokens: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheHitRate: null };
    const totalTokens = usage.totalTokens;
    const cw = usage.contextWindow;
    const usedForCw = usage.lastTotalTokens || totalTokens;
    const cwPct = cw > 0 ? Math.min(100, Math.round((usedForCw / cw) * 100)) : 0;
    const cwLevelCls = cwPct > 90 ? 'is-danger' : cwPct > 75 ? 'is-high' : '';
    const cacheHitRate = usage.cacheHitRate;
    const cacheHitLabel = cacheHitRate !== null ? `${cacheHitRate.toFixed(1)}%` : '';
    const tokenBtnText = [
      cw > 0 ? `${formatCompactNumber(usedForCw)} · ${cwPct}%` : formatCompactNumber(totalTokens),
      cacheHitLabel ? `缓存 ${cacheHitLabel}` : '',
    ].filter(Boolean).join(' · ');

    const subagentPopoverHtml = subagentMenuOpen
      ? `
        <div class="popover-menu gsb-popover is-align-right" role="menu" aria-label="子代理列表">
          <div class="gsb-popover-head">
            <span>子代理 (${subagents.length})</span>
            ${runningSubagentCount > 0 ? `<span class="gsb-popover-meta is-running">${runningSubagentCount} 运行中</span>` : ''}
          </div>
          ${subagents.length === 0
            ? '<div class="gsb-popover-empty">当前对话暂无子代理记录</div>'
            : `<div class="dock-subagent-list">
                ${subagents.map((sa) => {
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
            <div class="gsb-token-row"><span>输入</span><strong class="mono-stat">${formatCompactNumber(usage.inputTokens)}</strong></div>
            <div class="gsb-token-row"><span>输出</span><strong class="mono-stat">${formatCompactNumber(usage.outputTokens)}</strong></div>
            <div class="gsb-token-row"><span>缓存</span><strong class="mono-stat">${formatCompactNumber(usage.cachedTokens)}</strong></div>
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

    const compactingHtml = (telemetry?.isCompacting || thread?.compacting)
      ? `<span class="gsb-item gsb-compacting" title="Codex 正在整理并压缩当前对话上下文"><span class="cmd-status-dot is-running"></span><span>正在压缩上下文...</span></span>`
      : '';

    return `
      <div class="gsb-left">
        <span class="gsb-item gsb-engine" title="${escapeHtml(engineTooltip)}">
          <span class="cmd-status-dot ${sseDotCls}"></span>
          <span>${escapeHtml(engineFullText)}</span>
        </span>
        ${branchLabel
          ? `<span class="gsb-item gsb-branch" title="当前分支: ${escapeHtml(branchLabel)}">${ICONS.branch}<span>${escapeHtml(branchLabel)}</span></span>`
          : ''}
        ${metricsHtml}
        ${compactingHtml}
        ${activeApprovals.length > 0
          ? `<span class="gsb-item gsb-warn">需审批 ${activeApprovals.length}</span>`
          : ''}
      </div>
      <div class="gsb-right">
        <div class="gsb-popover-wrap${subagentMenuOpen ? ' is-open' : ''}">
          <button type="button" class="gsb-item gsb-btn${runningSubagentCount > 0 ? ' is-running' : ''}${subagentMenuOpen ? ' is-active' : ''}" data-action="toggle-dropdown" data-dropdown="statusSubagents" aria-haspopup="menu" aria-expanded="${subagentMenuOpen ? 'true' : 'false'}" title="查看当前对话子代理">${ICONS.agents}<span>子代理 ${subagents.length}</span></button>
          ${subagentPopoverHtml}
        </div>
        <div class="gsb-popover-wrap${tokenMenuOpen ? ' is-open' : ''}">
          <button type="button" class="gsb-item gsb-btn${tokenMenuOpen ? ' is-active' : ''}" data-action="toggle-dropdown" data-dropdown="statusTokens" aria-haspopup="dialog" aria-expanded="${tokenMenuOpen ? 'true' : 'false'}" title="查看 Token 与上下文明细">
            ${cw > 0 ? `<span class="gsb-ctx-bar"><span class="gsb-ctx-fill ${cwLevelCls}" style="width:${cwPct}%"></span></span>` : ''}
            <span class="mono-stat">${escapeHtml(tokenBtnText)}</span>
          </button>
          ${tokenPopoverHtml}
        </div>
        <button type="button" class="gsb-item gsb-btn gsb-sound-btn${state?.notifySound ? '' : ' is-muted'}" data-action="toggle-notify-sound" aria-pressed="${state?.notifySound ? 'true' : 'false'}" title="长任务与后台完成提醒：${state?.notifySound ? '已开启' : '已静音'}">${state?.notifySound ? ICONS.bell : ICONS.bellOff}</button>
        ${fallbackHtml}
      </div>
    `;
  }

  global.CodexDeck = Object.assign(global.CodexDeck || {}, {
    buildSidebarChromeHtml,
    buildSidebarBodyHtml,
    renderSidebarFooterHtml,
    renderGlobalStatusBarHtml,
  });
})(typeof window !== 'undefined' ? window : globalThis);
