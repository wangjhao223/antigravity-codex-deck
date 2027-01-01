/**
 * Shared icons, formatters, URL/DOM feedback helpers, and reusable card/dropdown
 * HTML renderers for Codex Deck.
 */
((global) => {
  'use strict';

  const {
    escapeHtml,
    highlightCodeLines,
    renderMarkdown,
    createEmptyFilePreview,
  } = global.CodexDeck;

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
    moreVert: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><circle class="ui-fill" cx="8" cy="3.5" r="1.2"/><circle class="ui-fill" cx="8" cy="8" r="1.2"/><circle class="ui-fill" cx="8" cy="12.5" r="1.2"/></svg>',
    bolt: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M9.1 1.75L3.6 8.65h4.05L6.9 14.25l5.5-6.9H8.35z"/></svg>',
    bell: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2a3.5 3.5 0 0 0-3.5 3.5v2.2c0 .6-.2 1.18-.58 1.65L3 10.5h10l-.92-1.15a2.65 2.65 0 0 1-.58-1.65V5.5A3.5 3.5 0 0 0 8 2z"/><path d="M6.5 12.25a1.5 1.5 0 0 0 3 0"/></svg>',
    bellOff: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 2.5l11 11"/><path d="M6.2 3.1A3.5 3.5 0 0 1 11.5 5.5v2.2c0 .38.08.75.24 1.09"/><path d="M4.5 5.8v1.9c0 .6-.2 1.18-.58 1.65L3 10.5h6.7"/><path d="M6.5 12.25a1.5 1.5 0 0 0 3 0"/></svg>',
    pin: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M9.6 2.3l4.1 4.1-1.3 1.3-.9-.2-2.7 2.7.3 1.7-1.1 1.1-2.3-2.3-3.2 3.2-.7-.7 3.2-3.2L2.7 7.7l1.1-1.1 1.7.3 2.7-2.7-.2-.9z"/></svg>',
    list: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 4h8M5.5 8h8M5.5 12h8"/><circle class="ui-fill" cx="2.75" cy="4" r="0.9"/><circle class="ui-fill" cx="2.75" cy="8" r="0.9"/><circle class="ui-fill" cx="2.75" cy="12" r="0.9"/></svg>',
    compress: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.25v3.5M6 4l2 2 2-2"/><path d="M8 13.75v-3.5M6 12l2-2 2 2"/><path d="M2.75 8h10.5"/></svg>',
    alert: '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="M8 5.25v3.25"/><circle class="ui-fill" cx="8" cy="10.85" r="0.85"/></svg>',
  };

  function safeExternalUrl(url) {
    const raw = String(url || '').trim();
    if (/^https?:\/\//i.test(raw)) return raw;
    return '';
  }

  function getSafePreviewUrl(rawUrl) {
    const s = String(rawUrl || '').trim();
    if (!s) return '';
    if (s.startsWith('blob:') || /^data:image\/[a-zA-Z0-9.+-]+;base64,/i.test(s)) return s;
    if (/^\/api\//.test(s) && !s.startsWith('//')) return s;
    return '';
  }

  function formatFileSize(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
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

  function formatDurationCompact(totalSeconds) {
    const sec = Math.max(0, Math.round(Number(totalSeconds || 0)));
    if (sec < 60) return `${sec}s`;
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m ${String(s).padStart(2, '0')}s`;
  }

  function formatCount(n) {
    const num = Number(n || 0);
    if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
    return String(num);
  }

  function formatCompactNumber(n) {
    const num = Number(n || 0);
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
    if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
    return String(num);
  }

  function formatCompactionTokenDelta(beforeTokens, afterTokens) {
    const before = Number(beforeTokens);
    const after = Number(afterTokens);
    if (!Number.isFinite(before) || !Number.isFinite(after) || before <= 0 || after <= 0 || after >= before) {
      return '';
    }
    const pct = Math.round(((before - after) / before) * 100);
    return `${formatCompactNumber(before)} → ${formatCompactNumber(after)} (-${pct}%)`;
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

  function formatSingleLineSummary(text, maxLen = 180) {
    const collapsed = String(text || '').replace(/\s+/g, ' ').trim();
    if (!collapsed) return '';
    if (collapsed.length <= maxLen) return collapsed;
    return `${collapsed.slice(0, maxLen - 1)}…`;
  }

  function getModelShortLabel(modelSlug, state) {
    const raw = String(modelSlug || '').trim();
    if (!raw || raw === 'default') return '';
    const found = Array.isArray(state?.models)
      ? state.models.find((m) => (m.model || m.id) === raw)
      : null;
    return found?.displayName || found?.model || raw;
  }

  function getQuickFillExamplePath(state) {
    const codexHome = state?.codex?.codexHome;
    if (typeof codexHome === 'string' && codexHome.includes('/')) {
      const base = codexHome.replace(/\/\.codex\/?$/, '');
      if (base) return base;
    }
    return '/home/user/my-project';
  }

  function flashCopyFeedback(btn) {
    if (typeof Element === 'undefined' || !(btn instanceof Element)) return;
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

  let notifyAudioCtx = null;

  function playCompletionChime(isError = false, enabled = true) {
    if (!enabled) return;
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
    const isExpanded = Boolean(state?.expandedKeys?.has(key));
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

  function renderUserInputCardHtml({ approvalId, summary, detail, pending, decision, answerSummary, busy, inDock, draft = null }) {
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

    const safeDraft = draft && draft.answers ? draft : { answers: {} };
    const disabledAttr = busy ? ' disabled' : '';

    const questionsHtml = questions.map((q, idx) => {
      const entry = safeDraft.answers[q.id] || { selected: '', custom: '' };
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

  function renderElicitationCardHtml({ approvalId, summary, detail, pending, decision, answerSummary, busy, inDock, draft = null }) {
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

    const safeDraft = draft && draft.form ? draft : { form: {} };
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
          const val = safeDraft.form[key] ?? propSchema?.default ?? '';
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
          value="${escapeHtml(String(safeDraft.form.__raw || ''))}"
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

  function renderApprovalCardHtml({ approvalId, kind, summary, detail, pending, decision, answerSummary = '', busy, inDock = false, draft = null }) {
    if (kind === 'user_input') {
      return renderUserInputCardHtml({ approvalId, summary, detail, pending, decision, answerSummary, busy, inDock, draft });
    }
    if (kind === 'elicitation') {
      return renderElicitationCardHtml({ approvalId, summary, detail, pending, decision, answerSummary, busy, inDock, draft });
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

  function renderFilePreviewHtml(state) {
    const fp = state?.filePreview || createEmptyFilePreview();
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

  global.CodexDeck = Object.assign(global.CodexDeck || {}, {
    ICONS,
    safeExternalUrl,
    getSafePreviewUrl,
    formatFileSize,
    formatTime,
    formatFullDateTime,
    formatRelativeTime,
    formatWorkDuration,
    formatDurationCompact,
    formatCount,
    formatCompactNumber,
    formatCompactionTokenDelta,
    formatDetailJson,
    formatSingleLineSummary,
    getModelShortLabel,
    getQuickFillExamplePath,
    flashCopyFeedback,
    playCompletionChime,
    renderPopoverDropdown,
    renderPlanProgressHtml,
    renderAgentQuestionsHtml,
    renderUserInputCardHtml,
    renderElicitationCardHtml,
    renderApprovalCardHtml,
    renderFilePreviewHtml,
  });
})(typeof window !== 'undefined' ? window : globalThis);
