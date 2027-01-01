/**
 * Pure HTML renderers for the composer context strip, queue tray, attachments,
 * model/effort/tier/permission controls, action buttons, and slash/@ menus.
 */
((global) => {
  'use strict';

  const {
    escapeHtml,
    PERMISSION_MODES,
    canUseWorktree,
    formatEffortLabel,
    getActiveProject,
    getActiveThread,
    getThreadTelemetry,
    getEffectiveDefaultModelSlug,
    getReasoningEffortOptionsForModel,
    getEffectiveDefaultReasoningEffort,
    getServiceTiersForModel,
    getEffectiveDefaultServiceTier,
    getEffectiveDefaultApprovalsReviewer,
    getPermissionProfileStatus,
    ICONS,
    getSafePreviewUrl,
    formatFileSize,
    formatCompactNumber,
    renderPopoverDropdown,
  } = global.CodexDeck;

  function renderSlashMenuHtml(slashMenu) {
    if (!slashMenu?.open || !Array.isArray(slashMenu.items) || slashMenu.items.length === 0) {
      return '';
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

    return sections.join('');
  }

  function renderMentionMenuHtml(mentionMenu) {
    if (!mentionMenu?.open || !Array.isArray(mentionMenu.items) || mentionMenu.items.length === 0) {
      return '';
    }

    return `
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

  function renderComposerAttachmentsHtml(state) {
    const list = Array.isArray(state?.composerAttachments) ? state.composerAttachments : [];
    if (list.length === 0) return '';
    return list.map((att) => {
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

  function renderComposerContextStripHtml(state) {
    const thread = getActiveThread(state);
    const project = getActiveProject(state);
    const projects = Array.isArray(state?.projects) ? state.projects : [];
    const wt = canUseWorktree(project);
    const telemetry = thread ? getThreadTelemetry(state) : null;
    const totalTokens = telemetry ? telemetry.usage.totalTokens : 0;
    const cw = telemetry ? telemetry.usage.contextWindow : 0;
    const usedForCw = telemetry ? (telemetry.usage.lastTotalTokens || totalTokens) : 0;
    const cwPct = cw > 0 ? Math.min(100, Math.round((usedForCw / cw) * 100)) : 0;
    const cacheHitLabel = telemetry && telemetry.usage.cacheHitRate !== null
      ? `${telemetry.usage.cacheHitRate.toFixed(1)}%`
      : '';

    let projectCtrlHtml = '';
    if (!thread && projects.length > 0) {
      const projectItems = projects.map((p) => ({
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
        isOpen: state?.openDropdown === 'project',
      });
    } else if (thread && project) {
      const cwdPath = thread.cwd || project.rootPath || '';
      projectCtrlHtml = `<span class="composer-ctx-chip" title="${escapeHtml(cwdPath)}">${ICONS.folder}<span>${escapeHtml(project.name)}</span></span>`;
    } else if (projects.length === 0) {
      projectCtrlHtml = `<button type="button" class="pill-toggle-btn" data-action="open-add-project">${ICONS.folder}<span>添加项目</span></button>`;
    }

    let worktreeCtrlHtml = '';
    if (!thread && wt.allowed) {
      const active = state?.draft?.workspaceMode === 'worktree';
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

    const isCompacting = Boolean(telemetry?.isCompacting || thread?.compacting);
    const compactingPillHtml = isCompacting
      ? `<span class="composer-compacting-pill" title="正在压缩对话上下文"><span class="cmd-status-dot is-running"></span><span>正在压缩上下文...</span></span>`
      : '';

    return `
      <div class="composer-ctx-left">${projectCtrlHtml}${worktreeCtrlHtml}</div>
      <div class="composer-ctx-right">${compactingPillHtml}${meterHtml}</div>
    `;
  }

  function renderComposerControlsHtml(state) {
    const thread = getActiveThread(state);
    const models = Array.isArray(state?.models) ? state.models : [];
    const currentModel = thread ? (thread.model || 'default') : (state?.draft?.model || 'default');
    const currentEffort = thread ? (thread.reasoningEffort || '') : (state?.draft?.reasoningEffort || '');
    const currentServiceTier = thread ? (thread.serviceTier || '') : (state?.draft?.serviceTier || '');
    const currentReviewer = thread ? (thread.approvalsReviewer || '') : (state?.draft?.approvalsReviewer || '');
    const currentPermission = thread ? (thread.permissionMode || 'supervised') : (state?.draft?.permissionMode || 'supervised');
    const effortOptions = getReasoningEffortOptionsForModel(state, currentModel);
    const serviceTiers = getServiceTiersForModel(state, currentModel);
    const effectiveDefaultSlug = getEffectiveDefaultModelSlug(state);
    const effectiveDefaultEffort = getEffectiveDefaultReasoningEffort(state, currentModel);
    const effectiveDefaultTier = getEffectiveDefaultServiceTier(state, currentModel);
    const effectiveDefaultReviewer = getEffectiveDefaultApprovalsReviewer(state);
    const codexMode = state?.codex?.mode || '';

    const defaultModelObj = (effectiveDefaultSlug
      ? models.find((m) => (m.model || m.id) === effectiveDefaultSlug)
      : null)
      || models.find((m) => m.isDefault)
      || models[0]
      || null;
    const selectedModelRecord = currentModel === 'default'
      ? defaultModelObj
      : (models.find((m) => (m.model || m.id) === currentModel) || defaultModelObj);

    const defaultModelDisplay = defaultModelObj?.displayName || defaultModelObj?.model || effectiveDefaultSlug || 'CLI 默认';
    const cfgModelRaw = state?.cliSettings?.config?.model || '';
    const modelItems = [
      {
        value: 'default',
        label: `默认 (${defaultModelDisplay})`,
        desc: cfgModelRaw
          ? `跟随 Codex CLI 配置 · ${cfgModelRaw}`
          : (defaultModelObj ? `系统默认 · ${defaultModelObj.model}` : '跟随 ~/.codex 默认配置'),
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
    const modelTriggerLabel = currentModel === 'default'
      ? `默认 · ${defaultModelDisplay}`
      : (selectedModelRecord?.displayName || currentModel);

    const defaultEffDisplay = effectiveDefaultEffort || 'auto';
    const effortItems = [
      {
        value: '',
        label: `默认 (${defaultEffDisplay})`,
        desc: state?.cliSettings?.config?.modelReasoningEffort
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
          desc: state?.cliSettings?.config?.serviceTier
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
        isOpen: state?.openDropdown === 'serviceTier',
      });
    }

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

    return `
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
        isOpen: state?.openDropdown === 'model',
      })}
      ${renderPopoverDropdown({
        id: 'effort',
        label: effortTriggerLabel,
        title: '切换推理深度',
        items: effortItems,
        selectedValue: currentEffort,
        isOpen: state?.openDropdown === 'effort',
      })}
      ${serviceTierCtrlHtml}
      ${renderPopoverDropdown({
        id: 'permission',
        label: permTriggerLabel,
        title: permTriggerTitle,
        sections: permissionSections,
        selectedValue: currentPermission,
        isOpen: state?.openDropdown === 'permission',
        align: 'right',
      })}
    `;
  }

  function renderComposerQueueTrayHtml(state) {
    const thread = getActiveThread(state);
    const queue = thread && Array.isArray(state?.queues?.[thread.id]) ? state.queues[thread.id] : [];
    if (queue.length === 0) return '';

    return `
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

  function renderComposerActionsHtml(state, options = {}) {
    const thread = options.thread !== undefined ? options.thread : getActiveThread(state);
    const isCompacting = Boolean(options.isCompacting !== undefined ? options.isCompacting : thread?.compacting);
    const isRunning = options.isRunning !== undefined
      ? options.isRunning
      : Boolean(thread && (thread.status === 'running' || thread.status === 'waiting_approval' || thread.compacting));
    const hasPendingQuestion = Boolean(options.hasPendingQuestion);
    const codexReady = options.codexReady !== undefined
      ? options.codexReady
      : Boolean(state?.codex?.available && !state?.codex?.needsLogin);
    const supportsSteer = options.supportsSteer !== undefined
      ? options.supportsSteer
      : Boolean(state?.codex?.supportsSteer);
    const hasProject = options.hasProject !== undefined
      ? options.hasProject
      : (Array.isArray(state?.projects) && state.projects.length > 0);

    if (hasPendingQuestion) {
      return `
        <button type="button" class="btn btn-danger btn-xs composer-stop-btn" data-action="abort-turn" title="中止当前任务">${ICONS.stop}<span>中止</span></button>
        <button type="button" class="btn btn-primary btn-xs composer-send-btn" data-action="send-prompt" title="提交回答 (Enter)">${ICONS.send}<span>回答</span></button>
      `;
    }

    if (isRunning) {
      const steerAllowed = supportsSteer && !isCompacting;
      const steerTitle = isCompacting
        ? '正在压缩上下文，完成后将自动发送排队消息'
        : (supportsSteer ? '立即发送纠偏指令 (Enter)' : '兼容模式不支持运行中插话');
      return `
        <button type="button" class="btn btn-danger btn-xs composer-stop-btn" data-action="abort-turn" title="${isCompacting ? '中止上下文压缩' : '中止当前任务'}">${ICONS.stop}<span>中止</span></button>
        <button type="button" class="btn btn-tinted btn-xs composer-queue-btn" data-action="queue-prompt" title="排入下一轮队列，当前轮完成后自动发送 (Alt+Enter)"><span>排队</span></button>
        <button type="button" class="btn btn-primary btn-xs composer-send-btn" data-action="send-prompt" ${steerAllowed ? '' : 'disabled'} title="${steerTitle}">${ICONS.send}<span>插话</span></button>
      `;
    }

    return `
      <button type="button" class="btn btn-primary composer-send-circle" data-action="send-prompt" ${codexReady && hasProject ? '' : 'disabled'} title="发送 (Enter)" aria-label="发送">${ICONS.send}</button>
    `;
  }

  global.CodexDeck = Object.assign(global.CodexDeck || {}, {
    renderSlashMenuHtml,
    renderMentionMenuHtml,
    renderComposerAttachmentsHtml,
    renderComposerContextStripHtml,
    renderComposerControlsHtml,
    renderComposerQueueTrayHtml,
    renderComposerActionsHtml,
  });
})(typeof window !== 'undefined' ? window : globalThis);
