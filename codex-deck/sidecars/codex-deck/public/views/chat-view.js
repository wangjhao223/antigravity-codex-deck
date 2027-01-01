/**
 * Pure HTML renderers for the main conversation timeline, process traces,
 * turn rail, draft hero, and onboarding view.
 */
((global) => {
  'use strict';

  const {
    escapeHtml,
    renderMarkdown,
    renderUnifiedDiffHtml,
    getActiveThread,
    computeCacheHitRate,
    formatCacheHitRate,
    groupTurnEvents,
    collapseTurnBlocks,
    ICONS,
    formatFullDateTime,
    formatRelativeTime,
    formatWorkDuration,
    formatCount,
    formatCompactNumber,
    formatCompactionTokenDelta,
    getModelShortLabel,
    getQuickFillExamplePath,
    renderPlanProgressHtml,
    renderAgentQuestionsHtml,
    renderApprovalCardHtml,
  } = global.CodexDeck;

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

  function renderTurnRailHtml(turns = [], activeTurnRailId = '') {
    const visibleTurns = (Array.isArray(turns) ? turns : []).filter((t) => t && t.kind !== 'compaction');
    return visibleTurns.map((turn, idx) => {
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

  function renderOnboardHtml(state, { hostWorkspacePaths = [], existingInputVal = '' } = {}) {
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
    return `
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

  function renderDraftHeroHtml(project) {
    const cwdPath = project?.rootPath || '';
    const isGit = Boolean(project?.isGitRepo);
    const gitLabel = isGit ? (project?.defaultBranch || 'Git') : '非 Git 目录';
    return `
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

  function renderActivityDetailItemHtml(block, state) {
    const isExpanded = Boolean(state?.expandedKeys?.has(block.key));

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
        busy: Boolean(state?.busyApprovals?.has(block.approvalId)),
        inDock: false,
      });
    }

    if (block.kind === 'status') {
      const isFailed = block.status === 'failed' || block.status === 'error' || block.level === 'error';
      return `<div class="event-status-line${isFailed ? ' is-failed' : ''}">• ${escapeHtml(block.message)}</div>`;
    }

    return '';
  }

  function renderActivityGroupHtml(group, state, turn = null, totalActivityGroups = 1) {
    const isExpanded = Boolean(state?.expandedKeys?.has(group.key));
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

  function renderTurnErrorCardHtml(errorText, { title = '执行失败', turnId = '', usageHtml = '', compact = false } = {}) {
    const cleanText = String(errorText || '').trim();
    const copyBtnHtml = cleanText
      ? (turnId
        ? `<button type="button" class="turn-error-copy-btn" data-action="copy-turn-error" data-turn-id="${escapeHtml(turnId)}" title="复制完整错误信息">${ICONS.copy}<span>复制</span></button>`
        : `<button type="button" class="turn-error-copy-btn" data-action="copy-error-text" data-error-text="${escapeHtml(cleanText)}" title="复制完整错误信息">${ICONS.copy}<span>复制</span></button>`)
      : '';
    return `
      <div class="turn-error-card${compact ? ' is-compact' : ''}" role="alert">
        <div class="turn-error-head">
          <div class="turn-error-head-left">
            ${ICONS.alert || ICONS.close}
            <span class="turn-error-title">${escapeHtml(title)}</span>
          </div>
          <div class="turn-error-head-right">
            ${usageHtml}
            ${copyBtnHtml}
          </div>
        </div>
        ${cleanText ? `<div class="turn-error-body">${escapeHtml(cleanText)}</div>` : ''}
      </div>
    `;
  }

  function renderCompactionDividerHtml(meta = {}) {
    const trigger = meta.trigger === 'auto' ? 'auto' : 'manual';
    const rawStatus = String(meta.status || 'completed').toLowerCase();
    const status = rawStatus === 'running' || rawStatus === 'failed' || rawStatus === 'aborted'
      ? rawStatus
      : 'completed';
    const startedAt = Number(meta.startedAt || 0);
    const finishedAt = Number(meta.finishedAt || 0);
    const durationMs = startedAt > 0 && finishedAt > startedAt ? (finishedAt - startedAt) : 0;
    const deltaText = formatCompactionTokenDelta(meta.beforeTokens, meta.afterTokens);
    const errText = String(meta.error || '').trim();
    const turnId = typeof meta.turnId === 'string' ? meta.turnId : '';

    let innerHtml = '';
    if (status === 'running') {
      const label = trigger === 'auto' ? '正在自动压缩上下文...' : '正在压缩对话上下文...';
      const startAttr = startedAt > 0 ? startedAt : Date.now();
      const initialElapsed = formatWorkDuration(Math.max(0, Date.now() - startAttr));
      const initialText = initialElapsed && initialElapsed !== '不到 1 秒' ? `已用 ${initialElapsed}` : '已用 0 秒';
      innerHtml = `
        <span class="cmd-status-dot is-running"></span>
        <span class="compaction-label">${escapeHtml(label)}</span>
        <span class="compaction-elapsed" data-compaction-started="${startAttr}">${escapeHtml(initialText)}</span>
      `;
    } else if (status === 'failed') {
      innerHtml = `
        ${ICONS.alert || ICONS.close}
        <span class="compaction-label">上下文压缩失败</span>
      `;
    } else if (status === 'aborted') {
      innerHtml = `
        ${ICONS.compress || ICONS.spark}
        <span class="compaction-label">已中止上下文压缩</span>
      `;
    } else {
      const label = trigger === 'auto' ? '已自动压缩上下文' : '上下文已压缩';
      const durationLabel = durationMs > 0 ? formatWorkDuration(durationMs) : '';
      innerHtml = `
        ${ICONS.check}
        <span class="compaction-label">${escapeHtml(label)}</span>
        ${deltaText ? `<span class="compaction-delta">${escapeHtml(deltaText)}</span>` : ''}
        ${durationLabel ? `<span class="compaction-duration">用时 ${escapeHtml(durationLabel)}</span>` : ''}
      `;
    }

    const dividerHtml = `
      <div class="compaction-divider is-${status}" role="status" aria-live="${status === 'running' ? 'polite' : 'off'}">
        <span class="compaction-line" aria-hidden="true"></span>
        <div class="compaction-pill is-${status}">${innerHtml}</div>
        <span class="compaction-line" aria-hidden="true"></span>
      </div>
    `;

    if (status === 'failed' && errText) {
      return `
        <div class="compaction-block-wrap">
          ${dividerHtml}
          ${renderTurnErrorCardHtml(errText, { title: '压缩失败详情', turnId, compact: true })}
        </div>
      `;
    }
    return dividerHtml;
  }

  function resolveCompactionTurnMeta(turn) {
    const c = turn?.compaction && typeof turn.compaction === 'object' ? turn.compaction : {};
    let evTrigger = '';
    let evBefore = null;
    let evAfter = null;
    let evStarted = 0;
    let evFinished = 0;
    let evError = '';
    for (const ev of Array.isArray(turn?.events) ? turn.events : []) {
      if (!ev) continue;
      if (ev.type === 'compaction_start') {
        if (ev.trigger) evTrigger = ev.trigger;
        if (ev.beforeTokens) evBefore = ev.beforeTokens;
        if (ev.ts && !evStarted) evStarted = ev.ts;
      } else if (ev.type === 'compaction_end') {
        if (ev.trigger && !evTrigger) evTrigger = ev.trigger;
        if (ev.beforeTokens && !evBefore) evBefore = ev.beforeTokens;
        if (ev.afterTokens) evAfter = ev.afterTokens;
        if (ev.ts) evFinished = ev.ts;
        if (ev.error) evError = ev.error;
      }
    }
    return {
      turnId: turn?.id || '',
      trigger: c.trigger || evTrigger || 'manual',
      status: turn.status || c.status || 'completed',
      startedAt: c.startedAt || turn.startedAt || evStarted || 0,
      finishedAt: c.finishedAt || turn.finishedAt || evFinished || 0,
      beforeTokens: c.beforeTokens || evBefore || null,
      afterTokens: c.afterTokens || evAfter || turn.usage?.lastTotalTokens || null,
      error: turn.error || c.error || evError || '',
    };
  }

  function renderTurnInnerHtml(turn, activeApprovals = [], state = {}, { threadBusy = false, prevTurn = null } = {}) {
    if (turn?.kind === 'compaction') {
      return `<div class="compaction-turn-row">${renderCompactionDividerHtml(resolveCompactionTurnMeta(turn))}</div>`;
    }
    const isTurnActive = turn.status === 'running' || turn.status === 'waiting_approval';
    const rawBlocks = groupTurnEvents(turn.events || [], activeApprovals, turn.id, isTurnActive);
    const { plan, displayBlocks } = collapseTurnBlocks(rawBlocks, turn.id, isTurnActive);

    const planHtml = renderPlanProgressHtml(plan, turn.id, isTurnActive, state);
    const totalActivityGroups = displayBlocks.filter((b) => b.kind === 'activity_group').length;
    const codexReady = Boolean(state?.codex?.available && !state?.codex?.needsLogin);
    const hasPendingQuestion = activeApprovals.some(
      (a) => (a.turnId === turn.id || !a.turnId) && (a.kind === 'user_input' || a.kind === 'elicitation')
    );
    const canReplyQuickQuestion = codexReady && (
      (!isTurnActive && !threadBusy)
      || hasPendingQuestion
      || Boolean(state?.codex?.supportsSteer)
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
          busy: Boolean(state?.busyApprovals?.has(block.approvalId)),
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
      if (block.kind === 'compaction') {
        return renderCompactionDividerHtml(block);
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

    const isFailed = turn.status === 'failed';
    const failedErrorCardHtml = isFailed
      ? renderTurnErrorCardHtml(turn.error || '未知错误', { title: '执行失败', turnId: turn.id, usageHtml })
      : '';
    const showStatusBadge = turn.status !== 'completed' && !isFailed;
    const showFooter = showStatusBadge;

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
      ${failedErrorCardHtml}
      ${showFooter
        ? `<div class="turn-footer ${turn.status === 'completed' ? 'is-quiet' : ''}">
            ${showStatusBadge ? `<span class="badge ${statusBadgeCls}">${escapeHtml(statusText)}</span>` : '<span></span>'}
            ${usageHtml}
          </div>`
        : ''}
    `;
  }

  global.CodexDeck = Object.assign(global.CodexDeck || {}, {
    extractTurnReplyText,
    getTurnRailPreview,
    renderTurnRailHtml,
    renderOnboardHtml,
    renderDraftHeroHtml,
    renderActivityDetailItemHtml,
    renderActivityGroupHtml,
    renderThinkingInlineHtml,
    renderFoldedProcessTraceHtml,
    renderTurnBlocksWithProcessTraces,
    renderTurnErrorCardHtml,
    renderCompactionDividerHtml,
    renderTurnInnerHtml,
  });
})(typeof window !== 'undefined' ? window : globalThis);
