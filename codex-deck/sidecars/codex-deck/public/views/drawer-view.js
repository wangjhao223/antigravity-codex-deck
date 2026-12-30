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
    groupTurnEvents,
    collapseTurnBlocks,
    ICONS,
    formatWorkDuration,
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

  global.CodexDeck = Object.assign(global.CodexDeck || {}, {
    renderSideChatMessagesHtml,
    renderSubagentInspectorHtml,
    renderSideChatTabsHtml,
    renderSideChatControlsHtml,
    renderSideChatCtxText,
    renderSideChatShellHtml,
    renderRightDrawerHeaderHtml,
  });
})(typeof window !== 'undefined' ? window : globalThis);
