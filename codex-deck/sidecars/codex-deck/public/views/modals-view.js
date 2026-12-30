/**
 * Pure HTML renderers for all modals, CLI feature rows, diagnostic banner,
 * and persistent goal banner.
 */
((global) => {
  'use strict';

  const {
    escapeHtml,
    getGoalStatusMeta,
    getActiveThread,
    ICONS,
    formatTime,
    formatDurationCompact,
    formatCompactNumber,
    getQuickFillExamplePath,
  } = global.CodexDeck;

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

  function getFilteredCliFeatures(state, cliSettingsModal) {
    const all = Array.isArray(state?.cliSettings?.experimentalFeatures)
      ? state.cliSettings.experimentalFeatures
      : [];
    const q = String(cliSettingsModal?.search || '').trim().toLowerCase();
    const filter = cliSettingsModal?.filter || 'common';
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

  function renderCliFeatureRowsHtml(state, cliSettingsModal) {
    const list = getFilteredCliFeatures(state, cliSettingsModal);
    if (list.length === 0) {
      return '<div class="drawer-empty">当前筛选条件下没有匹配的特性开关</div>';
    }
    const busySet = cliSettingsModal?.busyFeatures instanceof Set ? cliSettingsModal.busyFeatures : new Set();
    return list.map((feat) => {
      const busy = busySet.has(feat.name);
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

  function renderGoalBannerHtml(state) {
    const thread = getActiveThread(state);
    const goal = thread?.goal || null;
    if (!goal) return '';

    const meta = getGoalStatusMeta(goal.status);
    const tokensUsed = Number(goal.tokensUsed || 0);
    const hasBudget = typeof goal.tokenBudget === 'number' && goal.tokenBudget > 0;
    const progressPct = hasBudget ? Math.min(100, Math.round((tokensUsed / goal.tokenBudget) * 100)) : 0;
    const tokenText = hasBudget
      ? `${formatCompactNumber(tokensUsed)} / ${formatCompactNumber(goal.tokenBudget)} tokens`
      : `${formatCompactNumber(tokensUsed)} tokens`;
    const timeText = formatDurationCompact(goal.timeUsedSeconds);
    const canTogglePause = goal.status === 'active' || goal.status === 'paused';

    return `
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

  function renderDiagnosticBannerHtml(state) {
    const blocks = [];

    if (state?.authError) {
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

    if (state?.codex && (!state.codex.available || state.codex.needsLogin)) {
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

    if (state?.layoutMode === 'narrow' && state?.codex?.available && !state.codex?.needsLogin && state.codex?.mode === 'exec-fallback') {
      blocks.push(`
        <div class="compat-strip">
          <span>兼容模式（不支持运行中审批与纠偏）</span>
        </div>
      `);
    }

    return blocks.join('');
  }

  function renderAddProjectModalHtml(state, { folderBrowser, hostWorkspacePaths = [], prevName = '' } = {}) {
    const fb = folderBrowser || { currentPath: '', parentPath: '', isGitRepo: false, loading: false, picking: false, showHidden: false, error: '', shortcuts: [], directories: [] };
    const currentPath = fb.currentPath || hostWorkspacePaths[0] || getQuickFillExamplePath(state);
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
    const shortcutsHtml = Array.isArray(fb.shortcuts) && fb.shortcuts.length > 0
      ? `
        <div class="folder-shortcuts">
          ${fb.shortcuts.map((s) => `
            <button type="button" class="chip-btn${s.path === fb.currentPath ? ' is-active' : ''}" data-action="browse-dir" data-path="${escapeHtml(s.path)}">${escapeHtml(s.label)}</button>
          `).join('')}
        </div>
      `
      : '';

    let listHtml = '';
    if (fb.loading) {
      listHtml = '<div class="folder-browser-empty">正在读取目录...</div>';
    } else if (!Array.isArray(fb.directories) || fb.directories.length === 0) {
      listHtml = '<div class="folder-browser-empty">当前目录下没有子文件夹，可直接点击下方「添加当前目录」</div>';
    } else {
      listHtml = fb.directories.map((dir) => `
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

    return `
      <div class="modal-card is-folder-picker" role="dialog" aria-modal="true" aria-label="选择本地项目文件夹">
        <div class="modal-header">
          <h3>选择本地项目</h3>
          <button type="button" class="btn btn-ghost btn-xs" data-action="close-modal">×</button>
        </div>

        <div class="folder-picker-bar">
          <button type="button" class="btn btn-primary btn-xs" data-action="pick-native-dir" data-target="modal" ${fb.picking ? 'disabled' : ''}>
            ${fb.picking ? '正在等待系统资源管理器...' : '打开系统资源管理器选择文件夹'}
          </button>
          <label class="worktree-toggle" style="margin-left:auto;">
            <input id="browser-show-hidden" type="checkbox" data-action="toggle-browser-hidden" ${fb.showHidden ? 'checked' : ''}>
            <span>显示隐藏目录</span>
          </label>
        </div>

        ${workspaceSection}
        ${shortcutsHtml}

        <div class="folder-browser">
          <div class="folder-browser-toolbar">
            <button type="button" class="btn btn-xs" data-action="browse-dir" data-path="${escapeHtml(fb.parentPath || '')}" ${fb.parentPath ? '' : 'disabled'}>↑ 上级</button>
            <div class="folder-browser-cwd" title="${escapeHtml(fb.currentPath || '')}">
              <span>${escapeHtml(fb.currentPath || '未加载')}</span>
              ${fb.isGitRepo ? '<span class="badge badge-ok">Git</span>' : ''}
            </div>
          </div>
          ${fb.error ? `<div class="inline-alert inline-alert-error" style="margin:6px 8px 0;">${escapeHtml(fb.error)}</div>` : ''}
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
  }

  function renderDeleteThreadModalHtml(target) {
    const hasWorktree = target.workspaceMode === 'worktree' && Boolean(target.worktreeBranch);
    return `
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
  }

  function renderRestartConfirmModalHtml() {
    return `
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
  }

  function renderRevertTurnModalHtml(rt) {
    const isEditMode = rt.mode === 'edit';
    const preview = rt.prompt
      ? (rt.prompt.length > 100 ? `${rt.prompt.slice(0, 100)}…` : rt.prompt)
      : '（无文本指令）';
    return `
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
  }

  function renderGoalModalHtml(state, goalModal) {
    const thread = getActiveThread(state);
    const existing = thread?.goal || null;
    const statusMeta = existing ? getGoalStatusMeta(existing.status) : null;
    return `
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
  }

  function renderCliSettingsModalHtml(state, cliSettingsModal) {
    const cliFeatures = Array.isArray(state?.cliSettings?.experimentalFeatures)
      ? state.cliSettings.experimentalFeatures
      : [];
    const cfg = state?.cliSettings?.config || {};
    const profiles = Array.isArray(state?.cliSettings?.permissionProfiles)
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

    return `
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
              <input id="cli-feature-search" type="search" class="text-input cli-feature-search" value="${escapeHtml(cliSettingsModal.search || '')}" placeholder="搜索特性名或说明..." autocomplete="off">
              <div id="cli-feature-filters" class="cli-filter-pills">
                <button type="button" class="chip-btn ${cliSettingsModal.filter === 'common' ? 'is-active' : ''}" data-action="set-cli-feature-filter" data-filter="common">Beta / 常用 (${commonCount})</button>
                <button type="button" class="chip-btn ${cliSettingsModal.filter === 'enabled' ? 'is-active' : ''}" data-action="set-cli-feature-filter" data-filter="enabled">已开启 (${enabledCount})</button>
                <button type="button" class="chip-btn ${cliSettingsModal.filter === 'all' ? 'is-active' : ''}" data-action="set-cli-feature-filter" data-filter="all">全部 (${cliFeatures.length})</button>
              </div>
            </div>
            <div id="cli-feature-list" class="cli-feature-list">
              ${cliSettingsModal.loading && cliFeatures.length === 0
                ? '<div class="drawer-empty">正在读取 Codex CLI 特性开关...</div>'
                : renderCliFeatureRowsHtml(state, cliSettingsModal)}
            </div>
          </section>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-xs" data-action="close-modal">关闭</button>
        </div>
      </div>
    `;
  }

  function renderPatchModalHtml(patchModal) {
    const { patch, branch } = patchModal;
    return `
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
  }

  function renderArchiveModalHtml(state, { selectedArchiveIds = new Set() } = {}) {
    const threads = Array.isArray(state?.threads) ? state.threads : [];
    const projects = Array.isArray(state?.projects) ? state.projects : [];
    const archivedThreads = threads.filter((t) => t.archived);
    const projectMap = new Map(projects.map((p) => [p.id, p]));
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

    return `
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
  }

  function renderInfoModalHtml(infoModal) {
    const items = Array.isArray(infoModal?.items) ? infoModal.items : [];
    const itemsHtml = items.length > 0
      ? `
        <div class="info-modal-list">
          ${items.map((it) => `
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
      : `<div class="drawer-empty">${escapeHtml(infoModal?.emptyText || '暂无数据')}</div>`;
    return `
      <div class="modal-card is-folder-picker" role="dialog" aria-modal="true" aria-label="${escapeHtml(infoModal?.title || '')}">
        <div class="modal-header">
          <h3>${escapeHtml(infoModal?.title || '')}</h3>
          <button type="button" class="btn btn-ghost btn-xs" data-action="close-modal">${ICONS.close}</button>
        </div>
        ${itemsHtml}
        <div class="modal-footer">
          <button type="button" class="btn btn-xs" data-action="close-modal">关闭</button>
        </div>
      </div>
    `;
  }

  global.CodexDeck = Object.assign(global.CodexDeck || {}, {
    isCommonCliFeature,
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
  });
})(typeof window !== 'undefined' ? window : globalThis);
