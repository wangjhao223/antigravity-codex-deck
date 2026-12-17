((global) => {
  'use strict';

  const { escapeHtml } = global.CodexDeck;

/**
 * Extract readable file path from a `diff --git a/... b/...` header line.
 * @param {string} line
 * @returns {string}
 */
function extractDiffHeaderPath(line) {
  const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
  if (match) {
    return match[2];
  }
  return '';
}

/**
 * Render unified diff text as colorized, strictly HTML-escaped lines.
 * @param {string} diffText
 * @param {{ activeFilePath?: string }} [options]
 * @returns {string}
 */
function renderUnifiedDiffHtml(diffText, { activeFilePath = '' } = {}) {
  const raw = String(diffText ?? '');
  if (!raw.trim()) {
    return '<div class="diff-empty-note">工作区暂无代码改动</div>';
  }

  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  let currentFile = '';

  for (const line of lines) {
    let cls = 'diff-ctx';
    let attr = '';

    if (line.startsWith('diff --git ')) {
      currentFile = extractDiffHeaderPath(line);
      cls = 'diff-file-header';
      if (activeFilePath && currentFile === activeFilePath) {
        cls += ' is-active-file';
      }
      attr = currentFile ? ` data-diff-file="${escapeHtml(currentFile)}"` : '';
    } else if (
      line.startsWith('index ')
      || line.startsWith('new file mode ')
      || line.startsWith('deleted file mode ')
      || line.startsWith('rename from ')
      || line.startsWith('rename to ')
      || line.startsWith('similarity index ')
      || line.startsWith('--- ')
      || line.startsWith('+++ ')
    ) {
      cls = 'diff-meta';
    } else if (line.startsWith('@@')) {
      cls = 'diff-hunk';
    } else if (line.startsWith('+')) {
      cls = 'diff-add';
    } else if (line.startsWith('-')) {
      cls = 'diff-del';
    }

    html.push(`<div class="diff-line ${cls}"${attr}>${escapeHtml(line || ' ')}</div>`);
  }

  return `<div class="diff-code" role="region" aria-label="Unified Diff">${html.join('')}</div>`;
}

const STATUS_BADGE_MAP = {
  untracked: { label: '?', cls: 'is-added', title: '未跟踪' },
  '??': { label: '?', cls: 'is-added', title: '未跟踪' },
  added: { label: 'A', cls: 'is-added', title: '新增' },
  a: { label: 'A', cls: 'is-added', title: '新增' },
  deleted: { label: 'D', cls: 'is-deleted', title: '删除' },
  d: { label: 'D', cls: 'is-deleted', title: '删除' },
  renamed: { label: 'R', cls: 'is-renamed', title: '重命名' },
  r: { label: 'R', cls: 'is-renamed', title: '重命名' },
  copied: { label: 'C', cls: 'is-added', title: '复制' },
  c: { label: 'C', cls: 'is-added', title: '复制' },
  modified: { label: 'M', cls: 'is-modified', title: '修改' },
  m: { label: 'M', cls: 'is-modified', title: '修改' },
};

function statusBadgeInfo(status) {
  const raw = String(status || '').trim();
  const key = raw.toLowerCase();
  if (STATUS_BADGE_MAP[key]) return STATUS_BADGE_MAP[key];
  const prefix = key.slice(0, 1);
  if (STATUS_BADGE_MAP[prefix]) return STATUS_BADGE_MAP[prefix];
  return { label: raw ? raw.slice(0, 2).toUpperCase() : 'M', cls: 'is-modified', title: '修改' };
}

/**
 * Render the Diff & Worktree drawer body cleanly with strictly escaped values.
 * @param {{
 *   thread: object | null,
 *   diffState: {
 *     loading: boolean,
 *     error: string | null,
 *     data: object | null,
 *     actionBusy: boolean,
 *     actionResult: object | null,
 *     selectedFilePath: string,
 *   },
 * }} params
 * @returns {string}
 */
function renderDiffDrawerHtml({ thread, diffState }) {
  if (!thread) {
    return '<div class="drawer-empty">请先选择一个对话以查看文件改动。</div>';
  }

  const data = diffState.data;
  const isWorktree = thread.workspaceMode === 'worktree' && Boolean(thread.worktreeBranch);
  const summary = data?.summary || { filesChanged: 0, additions: 0, deletions: 0 };
  const files = Array.isArray(data?.files) ? data.files : [];

  const parts = [];

  if (isWorktree) {
    const busyAttr = diffState.actionBusy ? ' disabled' : '';
    parts.push(`
      <section class="worktree-panel">
        <div class="worktree-header">
          <span class="badge badge-worktree" title="${escapeHtml(thread.cwd || '')}">
            Worktree · ${escapeHtml(thread.worktreeBranch)}
          </span>
          <span class="worktree-hint">独立隔离分支</span>
        </div>
        <div class="worktree-actions">
          <button type="button" class="btn btn-primary btn-xs" data-action="worktree-merge"${busyAttr}>
            合并到主分支
          </button>
          <button type="button" class="btn btn-secondary btn-xs" data-action="worktree-patch"${busyAttr}>
            导出 Patch
          </button>
          <button type="button" class="btn btn-ghost btn-xs btn-danger-text" data-action="worktree-cleanup"${busyAttr}>
            清理 Worktree
          </button>
        </div>
        ${renderWorktreeActionResult(diffState.actionResult)}
      </section>
    `);
  }

  if (diffState.error) {
    parts.push(`<div class="inline-alert inline-alert-error">${escapeHtml(diffState.error)}</div>`);
  }

  if (diffState.loading && !data) {
    parts.push('<div class="drawer-empty">正在读取 Git Diff...</div>');
    return parts.join('');
  }

  if (data && !data.isGitRepo) {
    parts.push(`
      <div class="drawer-empty">
        当前工作目录不是 Git 仓库，无法生成 Diff。<br>
        <code class="mono-muted">${escapeHtml(thread.cwd || '')}</code>
      </div>
    `);
    return parts.join('');
  }

  if (data) {
    parts.push(`
      <div class="diff-summary-bar">
        <div class="diff-summary-left">
          ${data.branch ? `<span class="badge badge-neutral">${escapeHtml(data.branch)}</span>` : ''}
          <span class="diff-stat-text">${Number(summary.filesChanged || files.length)} 个文件</span>
          <span class="diff-count-add">+${Number(summary.additions || 0)}</span>
          <span class="diff-count-del">-${Number(summary.deletions || 0)}</span>
        </div>
        ${data.truncated ? '<span class="badge badge-warn">内容已截断</span>' : ''}
      </div>
    `);

    if (files.length > 0) {
      parts.push('<ul class="diff-file-list">');
      for (const file of files) {
        const badge = statusBadgeInfo(file.status);
        const activeCls = diffState.selectedFilePath === file.path ? ' is-selected' : '';
        parts.push(`
          <li>
            <button type="button" class="diff-file-item${activeCls}" data-action="select-diff-file" data-file-path="${escapeHtml(file.path)}" title="${escapeHtml(file.path)}">
              <span class="diff-status-badge ${badge.cls}" title="${badge.title}">${escapeHtml(badge.label)}</span>
              <span class="diff-file-path">${escapeHtml(file.path)}</span>
              <span class="diff-file-counts">
                <span class="diff-count-add">+${Number(file.additions || 0)}</span>
                <span class="diff-count-del">-${Number(file.deletions || 0)}</span>
              </span>
            </button>
          </li>
        `);
      }
      parts.push('</ul>');
    }

    parts.push(`
      <div class="diff-viewer-wrap">
        ${renderUnifiedDiffHtml(data.diff || '', { activeFilePath: diffState.selectedFilePath })}
      </div>
    `);
  }

  return parts.join('');
}

function renderWorktreeActionResult(result) {
  if (!result) return '';
  if (result.ok) {
    const msg = result.message || (result.mode === 'merge' ? '已合并到主分支' : '操作成功');
    return `<div class="inline-alert inline-alert-success">${escapeHtml(msg)}</div>`;
  }
  const codePrefix = result.code ? `[${result.code}] ` : '';
  return `<div class="inline-alert inline-alert-error">${escapeHtml(codePrefix + (result.error || '操作失败'))}</div>`;
}

global.CodexDeck = Object.assign(global.CodexDeck || {}, {
  renderUnifiedDiffHtml,
  renderDiffDrawerHtml,
});
})(typeof window !== 'undefined' ? window : globalThis);
