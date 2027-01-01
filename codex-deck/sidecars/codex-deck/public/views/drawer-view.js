/**
 * Pure HTML renderers for the right floating drawer: header, side-chat tabs,
 * messages, controls, context indicator, shell, and subagent inspector.
 */
((global) => {
  'use strict';

  const {
    escapeHtml,
    renderMarkdown,
    formatEffortLabel,
    getEffectiveDefaultModelSlug,
    getReasoningEffortOptionsForModel,
    getEffectiveDefaultReasoningEffort,
    getActiveTurns,
    getGoalStatusMeta,
    groupTurnEvents,
    collapseTurnBlocks,
    ICONS,
    formatWorkDuration,
    formatDurationCompact,
    formatCompactNumber,
    renderPopoverDropdown,
    renderThinkingInlineHtml,
    renderActivityGroupHtml,
    renderTurnBlocksWithProcessTraces,
  } = global.CodexDeck;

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

  function renderSubagentInspectorHtml(subagentInspector, state = null) {
    const ins = subagentInspector || { agentThreadId: '', label: '', model: '', data: null, loading: false, error: '' };
    const data = ins.data;
    const idText = String(ins.agentThreadId || '');
    const title = ins.label || data?.name || data?.agentNickname || idText.slice(0, 12);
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
        const rawBlocks = groupTurnEvents(turn.events || [], [], `sub:${idText}:${turn.id}`, isRunning);
        const { displayBlocks } = collapseTurnBlocks(rawBlocks, `sub:${turn.id}`, isRunning);
        const totalGroups = displayBlocks.filter((b) => b.kind === 'activity_group').length;
        const renderedBlocks = renderTurnBlocksWithProcessTraces(displayBlocks, (b) => {
          if (b.kind === 'text') return `<div class="event-markdown side-chat-md">${renderMarkdown(b.text)}</div>`;
          if (b.kind === 'thinking') return renderThinkingInlineHtml(b);
          if (b.kind === 'activity_group') return renderActivityGroupHtml(b, state, turn, totalGroups);
          return '';
        }, {
          tracePrefix: `sub:${idText}:${turn.id}`,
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
            <span class="mono-stat">${escapeHtml(idText.slice(0, 12))}…</span>
          </div>
        </div>
        <div class="subagent-detail-turns">${bodyHtml}</div>
      </div>
    `;
  }

  function resolveSideChatDisplayConfig(state, sideChat, mainThread) {
    const models = Array.isArray(state?.models) ? state.models : [];
    const mainModelSlug = mainThread?.model || state?.draft?.model || 'default';
    const effectiveDefaultSlug = getEffectiveDefaultModelSlug(state);
    const mainModelLookup = mainModelSlug === 'default' ? effectiveDefaultSlug : mainModelSlug;
    const mainModelObj = models.find((m) => (m.model || m.id) === mainModelLookup)
      || models.find((m) => m.isDefault)
      || null;
    const mainModelDisplay = mainModelObj?.displayName || mainModelObj?.model || (mainModelSlug === 'default' ? (effectiveDefaultSlug || 'CLI 默认') : mainModelSlug);

    const sideModelObj = sideChat?.model
      ? models.find((m) => (m.model || m.id) === sideChat.model)
      : null;
    const effectiveSideModel = sideChat?.model || mainModelSlug;
    const effectiveModelDisplay = sideChat?.model
      ? (sideModelObj?.displayName || sideChat.model)
      : mainModelDisplay;

    const rawMainEffort = mainThread?.reasoningEffort || state?.draft?.reasoningEffort || getEffectiveDefaultReasoningEffort(state, effectiveSideModel) || '';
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

  function renderSideChatTabsHtml(group, activeSideChat, state, mainThread) {
    const sessions = Array.isArray(group?.sessions) ? group.sessions : [];
    const showClose = sessions.length > 1;
    const tabsHtml = sessions.map((s, idx) => {
      const isActive = s.id === activeSideChat?.id;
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
    const models = Array.isArray(state?.models) ? state.models : [];
    const cfg = resolveSideChatDisplayConfig(state, activeSideChat, mainThread);
    const modelItems = [
      {
        value: '',
        label: `跟随主对话 (${cfg.mainModelDisplay})`,
        desc: '默认跟随主对话当前使用的模型',
      },
      ...models.map((m) => {
        const val = m.model || m.id;
        return {
          value: val,
          label: m.displayName || val,
          desc: m.displayName && m.displayName !== val ? val : (m.description || ''),
        };
      }),
    ];
    const sideModelLabel = activeSideChat?.model ? cfg.effectiveModelDisplay : '模型 · 跟随主对话';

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
        title: `侧边聊天模型：${activeSideChat?.model ? cfg.effectiveModelDisplay : `跟随主对话 (${cfg.mainModelDisplay})`}`,
        items: modelItems,
        selectedValue: activeSideChat?.model || '',
        isOpen: state?.openDropdown === 'sideModel',
        align: 'left',
      })}
      ${renderPopoverDropdown({
        id: 'sideEffort',
        label: sideEffortLabel,
        title: `侧边聊天推理强度：${cfg.effectiveEffortDisplay}`,
        items: effortItems,
        selectedValue: cfg.selectedEffort,
        isOpen: state?.openDropdown === 'sideEffort',
        align: 'left',
      })}
    `;
  }

  function renderSideChatCtxText(activeSideChat, mainThread, state) {
    const cfg = resolveSideChatDisplayConfig(state, activeSideChat, mainThread);
    const base = (activeSideChat?.forkedFromProviderThreadId || mainThread?.providerThreadId)
      ? '已继承主对话上下文'
      : '独立临时会话';
    const overrides = [];
    if (activeSideChat?.model) overrides.push(cfg.effectiveModelDisplay);
    if (cfg.selectedEffort) overrides.push(cfg.selectedEffort);
    return overrides.length > 0
      ? `${base} · ${overrides.join(' / ')}`
      : `${base} · 不污染主对话`;
  }

  function renderSideChatShellHtml({ sideGroup, sideChat, state, thread, sideDraftKey = '', draftText = '' }) {
    const isSideBusy = sideChat?.status === 'running';
    return `
      <div class="side-chat-shell">
        <div id="side-chat-tabs-bar" class="side-chat-tabs-bar">
          ${renderSideChatTabsHtml(sideGroup, sideChat, state, thread)}
        </div>
        <div class="side-chat-banner">
          <span id="side-chat-ctx-pill" class="side-chat-ctx-pill">${escapeHtml(renderSideChatCtxText(sideChat, thread, state))}</span>
        </div>
        <div id="side-chat-messages" class="side-chat-messages">
          ${renderSideChatMessagesHtml(sideChat, state)}
        </div>
        <div class="side-chat-composer">
          <textarea id="side-chat-input" class="side-chat-textarea" rows="2" data-side-chat-draft-key="${escapeHtml(sideDraftKey)}" placeholder="顺便问一句（Enter 发送，Shift+Enter 换行）...">${escapeHtml(draftText)}</textarea>
          <div class="side-chat-composer-footer">
            <div id="side-chat-controls" class="side-chat-controls">
              ${renderSideChatControlsHtml(state, sideChat, thread)}
            </div>
            <button id="side-chat-action-btn" type="button" class="btn ${isSideBusy ? 'btn-danger' : 'btn-primary'} btn-xs side-chat-action-btn" data-action="${isSideBusy ? 'abort-side-chat' : 'send-side-chat'}">${isSideBusy ? '中止' : '发送'}</button>
          </div>
        </div>
      </div>
    `;
  }

  function renderRightDrawerHeaderHtml({
    activeTab = 'side',
    subagentInspector = null,
    prevRightPanelTab = 'side',
    sideTabCountLabel = '',
    sideChat = null,
    telemetry = null,
    hasFilePreview = false,
    thread = null,
    diffLoading = false,
  }) {
    if (activeTab === 'subagent') {
      const ins = subagentInspector || { agentThreadId: '', loading: false };
      return `
        <div class="diff-drawer-header">
          <div class="subagent-drawer-head">
            <button type="button" class="btn btn-ghost btn-xs" data-action="close-subagent-detail">← ${prevRightPanelTab === 'diff' ? '改动' : '侧边聊天'}</button>
            <span class="subagent-drawer-label">子代理详情</span>
          </div>
          <div class="diff-drawer-actions">
            <button type="button" class="mini-icon-btn" data-action="copy-subagent-id" data-agent-thread-id="${escapeHtml(ins.agentThreadId || '')}" title="复制子代理 ID / codex resume">${ICONS.copy}</button>
            <button type="button" class="mini-icon-btn" data-action="refresh-subagent" ${ins.loading ? 'disabled' : ''} title="刷新子代理详情">${ICONS.refresh}</button>
            <button type="button" class="mini-icon-btn" data-action="close-diff" title="收起右侧栏">${ICONS.close}</button>
          </div>
        </div>
      `;
    }

    const filesChangedCount = Number(telemetry?.filesChangedCount || 0);
    const hasSideTurns = Array.isArray(sideChat?.turns) && sideChat.turns.length > 0;
    return `
      <div class="diff-drawer-header">
        <div class="panel-tabs" role="tablist">
          <button id="right-tab-side-btn" type="button" role="tab" aria-selected="${activeTab === 'side' ? 'true' : 'false'}" class="panel-tab ${activeTab === 'side' ? 'is-active' : ''}" data-action="set-right-tab" data-tab="side">侧边聊天${sideTabCountLabel}</button>
          <button type="button" role="tab" aria-selected="${activeTab === 'diff' ? 'true' : 'false'}" class="panel-tab ${activeTab === 'diff' ? 'is-active' : ''}" data-action="set-right-tab" data-tab="diff">改动${filesChangedCount ? ` (${filesChangedCount})` : ''}</button>
          ${hasFilePreview
            ? `<button type="button" role="tab" aria-selected="${activeTab === 'preview' ? 'true' : 'false'}" class="panel-tab ${activeTab === 'preview' ? 'is-active' : ''}" data-action="set-right-tab" data-tab="preview">源码</button>`
            : ''}
        </div>
        <div class="diff-drawer-actions">
          <span id="side-chat-reset-slot">${activeTab === 'side' && hasSideTurns
            ? `<button type="button" class="mini-icon-btn" data-action="reset-side-chat" title="清空并重置当前侧边聊天上下文">${ICONS.refresh}</button>`
            : ''}</span>
          ${activeTab === 'diff' && thread
            ? `<button type="button" class="mini-icon-btn" data-action="refresh-diff" ${diffLoading ? 'disabled' : ''} title="刷新 Diff">${ICONS.refresh}</button>`
            : ''}
          <button type="button" class="mini-icon-btn" data-action="close-diff" title="收起右侧栏">${ICONS.close}</button>
        </div>
      </div>
    `;
  }

  function getOverviewSubagentMeta(sa) {
    const st = String(sa?.status || '').toLowerCase();
    if (st === 'running' || st === 'inprogress' || st === 'in_progress' || st === 'pending' || st === 'pendinginit') {
      return { key: 'running', rank: 0, dotCls: 'is-running', text: '运行中' };
    }
    if (st === 'failed' || st === 'error' || st === 'errored') {
      return { key: 'failed', rank: 1, dotCls: 'is-fail', text: '失败' };
    }
    return { key: 'completed', rank: 2, dotCls: 'is-ok', text: '完成' };
  }

  function getOverviewTaskStatusMeta(status) {
    switch (String(status || '').toLowerCase()) {
      case 'running':
        return { text: '执行中...', cls: 'is-running' };
      case 'waiting_approval':
        return { text: '等待审批', cls: 'is-warn' };
      case 'completed':
        return { text: '已完成', cls: 'is-ok' };
      case 'aborted':
        return { text: '已中止', cls: 'is-muted' };
      case 'failed':
        return { text: '失败', cls: 'is-fail' };
      default:
        return { text: '待命', cls: 'is-muted' };
    }
  }

  function getLatestPlanSummary(turn) {
    const events = Array.isArray(turn?.events) ? turn.events : [];
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (ev && ev.type === 'plan_update' && Array.isArray(ev.steps) && ev.steps.length > 0) {
        let done = 0;
        for (const s of ev.steps) {
          const st = String(s?.status || '').toLowerCase();
          if (st === 'completed' || st === 'done') done += 1;
        }
        return { done, total: ev.steps.length };
      }
    }
    return null;
  }

  function renderOverviewFloatHtml({
    state = null,
    thread = null,
    project = null,
    telemetry = null,
    sideGroup = null,
    diffSummary = null,
    queueCount = 0,
    inspectedSubagentId = '',
    effectiveCollapsed = false,
    isOverlay = false,
    moreMenuOpen = false,
    hasTurns = undefined,
  } = {}) {
    const safeTelemetry = telemetry || {
      turnsCount: 0,
      subagents: [],
      commands: { total: 0, running: 0, ok: 0, failed: 0 },
      filesChangedCount: 0,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        cacheHitRate: null,
        contextWindow: 0,
        lastTotalTokens: 0,
      },
    };
    const rawSubagents = Array.isArray(safeTelemetry.subagents) ? safeTelemetry.subagents : [];
    const sortedSubagents = rawSubagents
      .map((sa, idx) => ({ sa, idx, meta: getOverviewSubagentMeta(sa) }))
      .sort((a, b) => {
        if (a.meta.rank !== b.meta.rank) return a.meta.rank - b.meta.rank;
        return Number(b.sa?.ts || 0) - Number(a.sa?.ts || 0) || a.idx - b.idx;
      });
    const runningCount = sortedSubagents.filter((item) => item.meta.key === 'running').length;

    if (effectiveCollapsed) {
      const pillBadgeHtml = runningCount > 0
        ? `<span class="cmd-status-dot is-running"></span><span class="overview-pill-badge is-running">子代理 ${runningCount}/${sortedSubagents.length}</span>`
        : (sortedSubagents.length > 0
            ? `<span class="overview-pill-badge">子代理 ${sortedSubagents.length}</span>`
            : '');
      return `
        <button
          type="button"
          class="overview-float-pill"
          data-action="toggle-overview-float"
          title="展开概览浮窗"
          aria-expanded="false"
        >
          ${ICONS.list}
          <span class="overview-pill-label">概览</span>
          ${pillBadgeHtml}
        </button>
      `;
    }

    // Section 1: Quick nav
    const diffAdd = Number(diffSummary?.additions || 0);
    const diffDel = Number(diffSummary?.deletions || 0);
    const hasDiffStats = Boolean(diffSummary && (diffAdd > 0 || diffDel > 0 || Number(diffSummary.filesChanged || 0) > 0));
    const filesChangedCount = Number(safeTelemetry.filesChangedCount || 0);
    const diffRightHtml = hasDiffStats
      ? `<span class="overview-nav-diff"><span class="overview-diff-add">+${diffAdd}</span><span class="overview-diff-del">-${diffDel}</span></span>`
      : (filesChangedCount > 0
          ? `<span class="overview-nav-meta">${filesChangedCount}</span>`
          : ICONS.chevron);

    const sideSessions = Array.isArray(sideGroup?.sessions) ? sideGroup.sessions : [];
    const anySideRunning = sideSessions.some((s) => s?.status === 'running');
    const meaningfulSideSessions = sideSessions.length > 1
      ? sideSessions
      : sideSessions.filter((s) => Array.isArray(s?.turns) && s.turns.length > 0);
    const sideRightHtml = anySideRunning
      ? '<span class="cmd-status-dot is-running"></span>'
      : (meaningfulSideSessions.length > 0
          ? `<span class="overview-nav-meta">${meaningfulSideSessions.length}</span>`
          : ICONS.chevron);

    const goal = thread?.goal || null;
    const goalMeta = goal && typeof getGoalStatusMeta === 'function'
      ? getGoalStatusMeta(goal.status)
      : null;
    const goalRightHtml = goalMeta
      ? `<span class="overview-goal-tag is-${escapeHtml(goalMeta.tone)}">${escapeHtml(goalMeta.label)}</span>`
      : ICONS.chevron;

    // Section 2: Subagents
    const subagentsBodyHtml = sortedSubagents.length === 0
      ? '<div class="overview-empty-hint">暂无派生子代理</div>'
      : `<div class="overview-subagent-list">
          ${sortedSubagents.map(({ sa, meta }) => {
            const hasId = Boolean(sa?.agentThreadId);
            const isActiveInspect = hasId && inspectedSubagentId && inspectedSubagentId === sa.agentThreadId;
            const statusText = meta.key === 'running'
              ? '运行中'
              : (meta.key === 'failed' ? '失败' : (sa?.model ? String(sa.model).replace(/^gpt-/i, '') : '完成'));
            const statusCls = meta.key === 'running' ? 'is-running' : (meta.key === 'failed' ? 'is-fail' : '');
            const rowTip = [
              sa?.label || '子代理',
              [sa?.model, sa?.reasoningEffort].filter(Boolean).join(' · '),
              meta.text,
              sa?.prompt || '',
              hasId ? '点击查看子代理详情' : '',
            ].filter(Boolean).join('\n');
            return `
              <button
                type="button"
                class="overview-list-row${hasId ? ' is-clickable' : ''}${isActiveInspect ? ' is-active' : ''}"
                ${hasId ? `data-action="open-subagent" data-agent-thread-id="${escapeHtml(sa.agentThreadId)}" data-agent-label="${escapeHtml(sa.label || '子代理')}" data-agent-model="${escapeHtml(sa.model || '')}" data-agent-status="${meta.key}"` : 'disabled'}
                title="${escapeHtml(rowTip)}"
              >
                <span class="cmd-status-dot ${meta.dotCls}"></span>
                <span class="overview-item-name">${escapeHtml(sa?.label || '子代理')}</span>
                <span class="overview-item-meta ${statusCls}">${escapeHtml(statusText)}</span>
                ${hasId ? ICONS.chevron : ''}
              </button>
            `;
          }).join('')}
        </div>`;

    // Section 3: Side Chats
    const visibleSideSessions = meaningfulSideSessions.slice(0, 5);
    const sideChatsBodyHtml = visibleSideSessions.length === 0
      ? '<div class="overview-empty-hint">点击 + 开启并行旁问</div>'
      : `<div class="overview-sidechat-list">
          ${visibleSideSessions.map((s, idx) => {
            const titleText = s?.title || `侧边 ${idx + 1}`;
            const isRunning = s?.status === 'running';
            return `
              <button
                type="button"
                class="overview-list-row is-clickable"
                data-action="open-overview-side-chat"
                data-side-chat-id="${escapeHtml(s.id || '')}"
                title="${escapeHtml(titleText)}"
              >
                <span class="overview-row-icon">${ICONS.sideChat}</span>
                <span class="overview-item-name">${escapeHtml(titleText)}</span>
                ${isRunning ? '<span class="cmd-status-dot is-running"></span>' : ICONS.chevron}
              </button>
            `;
          }).join('')}
        </div>`;

    // Section 4: Progress
    const isCompacting = Boolean(safeTelemetry?.isCompacting || thread?.compacting);
    const turns = state && typeof getActiveTurns === 'function' ? getActiveTurns(state) : [];
    const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
    let latestNormalTurn = null;
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i] && turns[i].kind !== 'compaction') {
        latestNormalTurn = turns[i];
        break;
      }
    }
    const effectiveStatus = thread?.status || latestTurn?.status || 'idle';
    const taskMeta = isCompacting
      ? { text: '正在压缩上下文...', cls: 'is-running' }
      : getOverviewTaskStatusMeta(effectiveStatus);
    const planSummary = getLatestPlanSummary(latestNormalTurn || latestTurn);
    const cmdAndFileCount = Number(safeTelemetry.commands?.total || 0) + filesChangedCount;
    let durationSec = 0;
    if (isCompacting) {
      const compactStarted = Number(
        (latestTurn?.kind === 'compaction' ? (latestTurn.compaction?.startedAt || latestTurn.startedAt) : 0)
        || latestTurn?.startedAt
        || 0,
      );
      if (compactStarted > 0) {
        durationSec = Math.max(0, Math.round((Date.now() - compactStarted) / 1000));
      }
    } else if (Number(latestTurn?.durationMs || 0) > 0) {
      durationSec = Math.round(Number(latestTurn.durationMs) / 1000);
    } else if (Number(latestTurn?.finishedAt || 0) > Number(latestTurn?.startedAt || 0)) {
      durationSec = Math.round((Number(latestTurn.finishedAt) - Number(latestTurn.startedAt)) / 1000);
    } else if ((effectiveStatus === 'running' || latestTurn?.status === 'running') && Number(latestTurn?.startedAt || 0) > 0) {
      durationSec = Math.max(0, Math.round((Date.now() - Number(latestTurn.startedAt)) / 1000));
    }
    const durationText = durationSec > 0 ? formatDurationCompact(durationSec) : '—';

    // Section 5: Context & Cache metrics
    const usage = safeTelemetry.usage || {};
    const totalTokens = Number(usage.totalTokens || 0);
    const cw = Number(usage.contextWindow || 0);
    const usedForCw = Number(usage.lastTotalTokens || totalTokens || 0);
    const cwPct = cw > 0 ? Math.min(100, Math.round((usedForCw / cw) * 100)) : 0;
    const cwLevelCls = cwPct >= 90 ? 'is-danger' : (cwPct >= 75 ? 'is-high' : '');
    const cwLabelText = formatCompactNumber(usedForCw);
    const cwValueText = cw > 0 ? `${cwPct}%` : '—';
    const rawCache = usage.cacheHitRate;
    const hasCache = rawCache !== null && rawCache !== undefined && Number.isFinite(Number(rawCache));
    const cachePct = hasCache ? Math.min(100, Math.max(0, Math.round(Number(rawCache)))) : 0;
    const cacheHitText = hasCache ? `${Number(rawCache).toFixed(1)}%` : '—';
    const inText = formatCompactNumber(Number(usage.inputTokens || 0));
    const outText = formatCompactNumber(Number(usage.outputTokens || 0));
    const queueNum = Number(queueCount || 0);

    const cwdPath = thread?.cwd || project?.rootPath || '';
    const effectiveHasTurns = hasTurns !== undefined ? Boolean(hasTurns) : turns.length > 0;
    const isWorktree = Boolean(thread?.workspaceMode === 'worktree' && thread?.worktreeBranch);
    const moreItems = [];
    if (thread?.providerThreadId) {
      moreItems.push({
        action: 'fork-current-thread',
        icon: ICONS.branch,
        label: '从当前进度创建分支',
        desc: '保留原对话，创建独立分支 (/fork)',
        disabled: thread.status === 'running' || thread.status === 'waiting_approval' || isCompacting,
      });
      moreItems.push({
        action: 'compact-current-thread',
        icon: ICONS.compress || ICONS.spark,
        label: '压缩上下文',
        desc: '压缩整理当前对话历史 (/compact)',
        disabled: thread.status === 'running' || thread.status === 'waiting_approval' || isCompacting,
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
    if (thread && effectiveHasTurns) {
      moreItems.push({
        action: 'copy-summary',
        icon: ICONS.copy,
        label: '复制当前对话摘要',
        desc: '复制本会话要点摘要',
      });
    }

    const moreMenuHtml = moreItems.length > 0
      ? `
        <div class="overview-more-wrap${moreMenuOpen ? ' is-open' : ''}">
          <button
            type="button"
            class="overview-pin-btn overview-more-btn${moreMenuOpen ? ' is-active' : ''}"
            data-action="toggle-dropdown"
            data-dropdown="threadMore"
            aria-haspopup="menu"
            aria-expanded="${moreMenuOpen ? 'true' : 'false'}"
            title="更多会话操作"
            aria-label="更多会话操作"
          >${ICONS.moreVert || ICONS.more}</button>
          ${moreMenuOpen
            ? `
              <div class="popover-menu is-align-right overview-more-menu" role="menu">
                ${moreItems.map((item) => `
                  <button
                    type="button"
                    role="menuitem"
                    class="popover-item${item.disabled ? ' is-disabled' : ''}"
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

    return `
      <div class="overview-float-card${isOverlay ? ' is-overlay' : ''}" role="region" aria-label="会话概览">
        <div class="overview-sec overview-sec-head">
          <div class="overview-sec-title-row">
            <span class="overview-sec-title">概览</span>
            <div class="overview-head-actions">
              ${moreMenuHtml}
              <button
                type="button"
                class="overview-pin-btn${isOverlay ? ' is-active' : ''}"
                data-action="toggle-overview-float"
                title="收起概览浮窗"
                aria-label="收起概览浮窗"
                aria-expanded="true"
              >${ICONS.pin}</button>
            </div>
          </div>
          ${isWorktree
            ? `<div class="overview-worktree-row"><span class="badge badge-worktree" title="${escapeHtml(cwdPath || thread.worktreeBranch)}">${escapeHtml(thread.worktreeBranch)}</span></div>`
            : ''}
          <div class="overview-nav-list">
            <button type="button" class="overview-nav-row" data-action="open-overview-diff" title="打开改动审查">
              <span class="overview-row-icon">${ICONS.diff}</span>
              <span class="overview-item-name">改动审查</span>
              ${diffRightHtml}
            </button>
            <button type="button" class="overview-nav-row" data-action="open-overview-side-chat-tab" title="打开侧边聊天">
              <span class="overview-row-icon">${ICONS.sideChat}</span>
              <span class="overview-item-name">侧边聊天</span>
              ${sideRightHtml}
            </button>
            <button type="button" class="overview-nav-row" data-action="open-goal-modal" title="查看或设置持续目标">
              <span class="overview-row-icon">${ICONS.target}</span>
              <span class="overview-item-name">持续目标</span>
              ${goalRightHtml}
            </button>
            <button type="button" class="overview-nav-row" data-action="open-cli-settings" title="打开 CLI 设置">
              <span class="overview-row-icon">${ICONS.settings}</span>
              <span class="overview-item-name">CLI 设置</span>
              ${ICONS.chevron}
            </button>
          </div>
        </div>

        <div class="overview-card-body">
          <div class="overview-sec overview-sec-subagents">
            <div class="overview-sec-header">
              <span class="overview-sec-label-group">
                <span class="overview-sec-label">子代理</span>
                <span class="overview-count-pill">${sortedSubagents.length}</span>
              </span>
              ${runningCount > 0 ? `<span class="overview-running-tag">${runningCount} 运行中</span>` : ''}
            </div>
            ${subagentsBodyHtml}
          </div>

          <div class="overview-sec overview-sec-sidechats">
            <div class="overview-sec-header">
              <span class="overview-sec-label-group">
                <span class="overview-sec-label">侧边聊天</span>
                <span class="overview-count-pill">${meaningfulSideSessions.length}</span>
              </span>
              <button
                type="button"
                class="overview-mini-add-btn"
                data-action="new-overview-side-chat"
                title="新建侧边聊天"
                aria-label="新建侧边聊天"
              >${ICONS.plus}</button>
            </div>
            ${sideChatsBodyHtml}
          </div>

          <div class="overview-sec overview-sec-progress">
            <div class="overview-sec-header">
              <span class="overview-sec-label">任务进度</span>
              ${planSummary ? `<span class="overview-count-pill">计划 ${planSummary.done}/${planSummary.total}</span>` : ''}
            </div>
            <div class="overview-progress-status ${taskMeta.cls}">
              ${(effectiveStatus === 'running' || isCompacting) ? '<span class="cmd-status-dot is-running"></span>' : ''}
              <span>${escapeHtml(taskMeta.text)}</span>
            </div>
            <div class="overview-progress-meta">
              <button
                type="button"
                class="overview-progress-link"
                data-action="${filesChangedCount > 0 ? 'open-overview-diff' : 'scroll-latest-turn'}"
                title="${filesChangedCount > 0 ? '点击查看改动审查' : '点击跳转至最新回合'}"
              >工具调用 <span class="overview-num">${cmdAndFileCount}</span></button>
              <span class="overview-progress-stat">用时 <span class="overview-num">${escapeHtml(durationText)}</span></span>
            </div>
          </div>

          <div class="overview-sec overview-sec-metrics">
            <div class="overview-sec-header">
              <span class="overview-sec-label">上下文与用量</span>
              ${queueNum > 0 ? `<span class="overview-queue-pill">队列 ${queueNum}</span>` : ''}
            </div>
            <div class="overview-meter-list">
              <div class="overview-meter-row">
                <span class="overview-meter-label">上下文</span>
                <span class="overview-meter-pill" title="${escapeHtml(cw > 0 ? `上下文已用 ${cwLabelText} / ${formatCompactNumber(cw)} (${cwPct}%)` : `当前累计用量 ${cwLabelText}`)}">
                  <span class="overview-meter-name">${escapeHtml(cwLabelText)}</span>
                  <span class="overview-meter-val">${escapeHtml(cwValueText)}</span>
                  <span class="overview-meter-bar ${cwLevelCls}" style="width:${cw > 0 ? cwPct : 0}%"></span>
                </span>
              </div>
              <div class="overview-meter-row">
                <span class="overview-meter-label">缓存命中</span>
                <span class="overview-meter-pill" title="${escapeHtml(hasCache ? `缓存命中率 ${cacheHitText}` : '暂无缓存命中数据')}">
                  <span class="overview-meter-name">缓存</span>
                  <span class="overview-meter-val">${escapeHtml(cacheHitText)}</span>
                  <span class="overview-meter-bar is-cache" style="width:${cachePct}%"></span>
                </span>
              </div>
            </div>
            <div class="overview-usage-foot">输入 ${escapeHtml(inText)} · 输出 ${escapeHtml(outText)}</div>
          </div>
        </div>
      </div>
    `;
  }

  global.CodexDeck = Object.assign(global.CodexDeck || {}, {
    renderSideChatMessagesHtml,
    renderSubagentInspectorHtml,
    renderSideChatTabsHtml,
    renderSideChatControlsHtml,
    renderSideChatCtxText,
    renderSideChatShellHtml,
    renderRightDrawerHeaderHtml,
    renderOverviewFloatHtml,
  });
})(typeof window !== 'undefined' ? window : globalThis);
