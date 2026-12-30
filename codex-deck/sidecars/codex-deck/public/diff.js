((global) => {
  'use strict';

  const { escapeHtml } = global.CodexDeck;

  const AUTO_COLLAPSE_LINE_THRESHOLD = 350;

  function unquoteGitPath(rawPath) {
    let p = String(rawPath || '').trim();
    if (p.startsWith('"') && p.endsWith('"') && p.length >= 2) {
      p = p.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    return p;
  }

  function stripDiffPrefix(rawPath) {
    const p = unquoteGitPath(rawPath);
    if (p === '/dev/null') return '';
    if (p.startsWith('a/') || p.startsWith('b/')) return p.slice(2);
    return p;
  }

  /**
   * Extract old/new paths from a `diff --git a/... b/...` header line.
   * @param {string} line
   * @returns {{ oldPath: string, newPath: string }}
   */
  function extractDiffHeaderPaths(line) {
    const match = line.match(/^diff --git (?:"a\/((?:\\.|[^"])*)"|a\/(.+?)) (?:"b\/((?:\\.|[^"])*)"|b\/(.+))$/);
    if (match) {
      return {
        oldPath: match[1] !== undefined ? unquoteGitPath(`"${match[1]}"`) : match[2],
        newPath: match[3] !== undefined ? unquoteGitPath(`"${match[3]}"`) : match[4],
      };
    }
    return { oldPath: '', newPath: '' };
  }

  /**
   * Parse a hunk header `@@ -oldStart,oldCount +newStart,newCount @@ ...`
   * @param {string} line
   * @returns {{ oldStart: number, newStart: number }}
   */
  function parseHunkHeader(line) {
    const match = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
    if (!match) return { oldStart: 1, newStart: 1 };
    return {
      oldStart: Number.parseInt(match[1], 10) || 1,
      newStart: Number.parseInt(match[2], 10) || 1,
    };
  }

  function createDiffFileRecord(path = '', oldPath = '') {
    return {
      path,
      oldPath,
      status: 'modified',
      additions: 0,
      deletions: 0,
      lineCount: 0,
      metaLines: [],
      hunks: [],
    };
  }

  /**
   * Parse unified diff text into structured per-file records with exact old/new line numbers.
   * Preserves valuable metadata (`rename from/to`, `Binary files`, `new/deleted file mode`)
   * and filters out noisy `diff --git` / `index` / `---` / `+++` / `similarity index` lines.
   * Falls back cleanly to a single card for non-`diff --git` patch text.
   * @param {string} diffText
   * @returns {Array<object>}
   */
  function parseUnifiedDiffFiles(diffText) {
    const raw = String(diffText ?? '');
    if (!raw.trim()) return [];

    const normalized = raw.replace(/\r\n?/g, '\n');
    const lines = normalized.split('\n');
    if (normalized.endsWith('\n') && lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }

    const files = [];
    let currentFile = null;
    let currentHunk = null;
    let oldLine = 1;
    let newLine = 1;

    const ensureFile = (fallbackPath = 'patch') => {
      if (!currentFile) {
        currentFile = createDiffFileRecord(fallbackPath, '');
        files.push(currentFile);
      }
      return currentFile;
    };

    const ensureHunk = () => {
      const file = ensureFile();
      if (!currentHunk) {
        currentHunk = { header: '', lines: [] };
        file.hunks.push(currentHunk);
      }
      return currentHunk;
    };

    for (const line of lines) {
      if (line.startsWith('diff --git ')) {
        const { oldPath, newPath } = extractDiffHeaderPaths(line);
        currentFile = createDiffFileRecord(newPath || oldPath || 'unknown', oldPath || '');
        currentHunk = null;
        files.push(currentFile);
        continue;
      }

      if (line.startsWith('@@')) {
        const file = ensureFile();
        const starts = parseHunkHeader(line);
        oldLine = starts.oldStart;
        newLine = starts.newStart;
        currentHunk = { header: line, lines: [] };
        file.hunks.push(currentHunk);
        continue;
      }

      if (!currentHunk) {
        if (line.startsWith('new file mode ')) {
          const file = ensureFile();
          file.status = 'added';
          file.metaLines.push(line);
          continue;
        }
        if (line.startsWith('deleted file mode ')) {
          const file = ensureFile();
          file.status = 'deleted';
          file.metaLines.push(line);
          continue;
        }
        if (line.startsWith('rename from ')) {
          const file = ensureFile();
          file.status = 'renamed';
          const fromPath = line.slice('rename from '.length).trim();
          if (fromPath) file.oldPath = fromPath;
          file.metaLines.push(line);
          continue;
        }
        if (line.startsWith('rename to ')) {
          const file = ensureFile();
          file.status = 'renamed';
          const toPath = line.slice('rename to '.length).trim();
          if (toPath) file.path = toPath;
          file.metaLines.push(line);
          continue;
        }
        if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
          const file = ensureFile();
          file.metaLines.push(line);
          continue;
        }
        if (line.startsWith('--- ')) {
          const file = ensureFile();
          const rawOld = line.slice(4).trim();
          if (rawOld === '/dev/null') {
            file.status = 'added';
          } else {
            const p = stripDiffPrefix(rawOld);
            if (p && !file.oldPath) file.oldPath = p;
            if (p && (!file.path || file.path === 'patch')) file.path = p;
          }
          continue;
        }
        if (line.startsWith('+++ ')) {
          const file = ensureFile();
          const rawNew = line.slice(4).trim();
          if (rawNew === '/dev/null') {
            file.status = 'deleted';
          } else {
            const p = stripDiffPrefix(rawNew);
            if (p && (!file.path || file.path === 'patch' || file.path === file.oldPath)) {
              file.path = p;
            }
          }
          continue;
        }
        if (
          line.startsWith('index ')
          || line.startsWith('similarity index ')
          || line.startsWith('dissimilarity index ')
          || line.startsWith('old mode ')
          || line.startsWith('new mode ')
          || line.startsWith('copy from ')
          || line.startsWith('copy to ')
        ) {
          continue;
        }
        if (!line) continue;

        // Non-standard patch fragment without `@@` header
        const hunk = ensureHunk();
        const file = ensureFile();
        if (line.startsWith('+')) {
          hunk.lines.push({ type: 'add', oldLine: null, newLine: newLine++, text: line.slice(1) });
          file.additions += 1;
        } else if (line.startsWith('-')) {
          hunk.lines.push({ type: 'del', oldLine: oldLine++, newLine: null, text: line.slice(1) });
          file.deletions += 1;
        } else if (line.startsWith('\\')) {
          hunk.lines.push({ type: 'meta', oldLine: null, newLine: null, text: line });
        } else {
          hunk.lines.push({ type: 'ctx', oldLine: oldLine++, newLine: newLine++, text: line.startsWith(' ') ? line.slice(1) : line });
        }
        continue;
      }

      const file = ensureFile();
      if (line.startsWith('+')) {
        currentHunk.lines.push({ type: 'add', oldLine: null, newLine: newLine++, text: line.slice(1) });
        file.additions += 1;
      } else if (line.startsWith('-')) {
        currentHunk.lines.push({ type: 'del', oldLine: oldLine++, newLine: null, text: line.slice(1) });
        file.deletions += 1;
      } else if (line.startsWith('\\')) {
        currentHunk.lines.push({ type: 'meta', oldLine: null, newLine: null, text: line });
      } else if (line.startsWith(' ')) {
        currentHunk.lines.push({ type: 'ctx', oldLine: oldLine++, newLine: newLine++, text: line.slice(1) });
      } else {
        currentHunk.lines.push({ type: 'ctx', oldLine: oldLine++, newLine: newLine++, text: line });
      }
    }

    for (const file of files) {
      if (!file.path) file.path = file.oldPath || 'patch';
      let count = 0;
      for (const hunk of file.hunks) {
        count += hunk.lines.length;
      }
      file.lineCount = count;
    }

    return files;
  }

  /**
   * Pair consecutive deletions and additions for side-by-side split view.
   * @param {Array<object>} hunkLines
   * @returns {Array<{ left: object | null, right: object | null }>}
   */
  function buildSplitRows(hunkLines) {
    const rows = [];
    let i = 0;
    while (i < hunkLines.length) {
      const line = hunkLines[i];
      if (line.type === 'del') {
        const dels = [];
        while (i < hunkLines.length && hunkLines[i].type === 'del') {
          dels.push(hunkLines[i]);
          i += 1;
        }
        const adds = [];
        while (i < hunkLines.length && hunkLines[i].type === 'add') {
          adds.push(hunkLines[i]);
          i += 1;
        }
        const maxLen = Math.max(dels.length, adds.length);
        for (let k = 0; k < maxLen; k += 1) {
          rows.push({ left: dels[k] || null, right: adds[k] || null });
        }
      } else if (line.type === 'add') {
        rows.push({ left: null, right: line });
        i += 1;
      } else {
        rows.push({ left: line, right: line });
        i += 1;
      }
    }
    return rows;
  }

  function renderUnifiedRow(line) {
    let cls = 'diff-ctx';
    let sign = '';
    let oldNo = '';
    let newNo = '';

    if (line.type === 'add') {
      cls = 'diff-add';
      sign = '+';
      newNo = line.newLine != null ? String(line.newLine) : '';
    } else if (line.type === 'del') {
      cls = 'diff-del';
      sign = '-';
      oldNo = line.oldLine != null ? String(line.oldLine) : '';
    } else if (line.type === 'meta') {
      cls = 'diff-meta';
    } else {
      oldNo = line.oldLine != null ? String(line.oldLine) : '';
      newNo = line.newLine != null ? String(line.newLine) : '';
    }

    const codeText = line.text === '' ? ' ' : line.text;
    return `<div class="diff-row ${cls}"><span class="diff-ln diff-ln-old">${oldNo}</span><span class="diff-ln diff-ln-new">${newNo}</span><span class="diff-sign">${sign}</span><span class="diff-text">${escapeHtml(codeText)}</span></div>`;
  }

  function renderSplitCell(side, line) {
    const sideCls = side === 'left' ? 'diff-split-left' : 'diff-split-right';
    if (!line) {
      return `<div class="diff-split-cell ${sideCls} diff-empty"><span class="diff-ln"></span><span class="diff-sign"></span><span class="diff-text"></span></div>`;
    }
    let cls = 'diff-ctx';
    let sign = '';
    let no = '';
    if (line.type === 'del') {
      cls = 'diff-del';
      sign = '-';
      no = line.oldLine != null ? String(line.oldLine) : '';
    } else if (line.type === 'add') {
      cls = 'diff-add';
      sign = '+';
      no = line.newLine != null ? String(line.newLine) : '';
    } else if (line.type === 'meta') {
      cls = 'diff-meta';
    } else {
      const n = side === 'left' ? line.oldLine : line.newLine;
      no = n != null ? String(n) : '';
    }
    const codeText = line.text === '' ? ' ' : line.text;
    return `<div class="diff-split-cell ${sideCls} ${cls}"><span class="diff-ln">${no}</span><span class="diff-sign">${sign}</span><span class="diff-text">${escapeHtml(codeText)}</span></div>`;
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
   * Render unified or split diff text as seamless per-file cards with line numbers.
   * @param {string} diffText
   * @param {{
   *   activeFilePath?: string,
   *   viewMode?: 'unified' | 'split',
   *   wrapLines?: boolean,
   *   collapsedFiles?: Record<string, boolean>,
   *   fileMetaMap?: Record<string, object>,
   * }} [options]
   * @returns {string}
   */
  function renderUnifiedDiffHtml(diffText, {
    activeFilePath = '',
    viewMode = 'unified',
    wrapLines = false,
    collapsedFiles = {},
    fileMetaMap = {},
  } = {}) {
    const raw = String(diffText ?? '');
    if (!raw.trim()) {
      return '<div class="diff-empty-note">工作区暂无代码改动</div>';
    }

    const mode = viewMode === 'split' ? 'split' : 'unified';
    const isWrap = Boolean(wrapLines);
    const files = parseUnifiedDiffFiles(raw);
    if (files.length === 0) {
      return '<div class="diff-empty-note">工作区暂无代码改动</div>';
    }

    const cards = [];
    for (const file of files) {
      const meta = fileMetaMap && typeof fileMetaMap === 'object' ? fileMetaMap[file.path] : null;
      const status = meta?.status || file.status || 'modified';
      const badge = statusBadgeInfo(status);
      const hasHunks = file.hunks.length > 0;
      const additions = hasHunks ? file.additions : Number(meta?.additions ?? file.additions ?? 0);
      const deletions = hasHunks ? file.deletions : Number(meta?.deletions ?? file.deletions ?? 0);
      const lineCount = file.lineCount;
      const isActive = Boolean(activeFilePath && file.path === activeFilePath);
      const hasManual = collapsedFiles
        && Object.prototype.hasOwnProperty.call(collapsedFiles, file.path)
        && typeof collapsedFiles[file.path] === 'boolean';
      const isCollapsed = hasManual ? collapsedFiles[file.path] : (lineCount > AUTO_COLLAPSE_LINE_THRESHOLD);

      let bodyHtml = '';
      if (isCollapsed) {
        bodyHtml = `<button type="button" class="diff-collapsed-bar" data-action="toggle-diff-file" data-file-path="${escapeHtml(file.path)}">展开 ${lineCount} 行变更</button>`;
      } else {
        const rowsHtml = [];
        if (mode === 'split') {
          for (const metaLine of file.metaLines) {
            rowsHtml.push(`<div class="diff-split-hunk diff-meta">${escapeHtml(metaLine)}</div>`);
          }
          for (const hunk of file.hunks) {
            if (hunk.header) {
              rowsHtml.push(`<div class="diff-split-hunk">${escapeHtml(hunk.header)}</div>`);
            }
            const pairs = buildSplitRows(hunk.lines);
            for (const pair of pairs) {
              rowsHtml.push(`<div class="diff-split-row">${renderSplitCell('left', pair.left)}${renderSplitCell('right', pair.right)}</div>`);
            }
          }
        } else {
          for (const metaLine of file.metaLines) {
            rowsHtml.push(`<div class="diff-row diff-meta"><span class="diff-ln diff-ln-old"></span><span class="diff-ln diff-ln-new"></span><span class="diff-sign"></span><span class="diff-text">${escapeHtml(metaLine)}</span></div>`);
          }
          for (const hunk of file.hunks) {
            if (hunk.header) {
              rowsHtml.push(`<div class="diff-row diff-hunk"><span class="diff-ln diff-ln-old"></span><span class="diff-ln diff-ln-new"></span><span class="diff-sign"></span><span class="diff-text">${escapeHtml(hunk.header)}</span></div>`);
            }
            for (const line of hunk.lines) {
              rowsHtml.push(renderUnifiedRow(line));
            }
          }
        }

        bodyHtml = `<div class="diff-patch${isWrap ? ' is-wrap' : ''}${mode === 'split' ? ' is-split' : ' is-unified'}">${rowsHtml.join('')}</div>`;
      }

      cards.push(`
        <section class="diff-file-card${isActive ? ' is-active-file' : ''}${isCollapsed ? ' is-collapsed' : ''}" data-diff-file="${escapeHtml(file.path)}">
          <div class="diff-tools">
            <button type="button" class="diff-file-toggle" data-action="toggle-diff-file" data-file-path="${escapeHtml(file.path)}" aria-expanded="${!isCollapsed}">
              <span class="diff-chevron"></span>
              <span class="diff-status-badge ${badge.cls}" title="${badge.title}">${escapeHtml(badge.label)}</span>
              <span class="diff-tools-path" title="${escapeHtml(file.path)}">${escapeHtml(file.path)}</span>
            </button>
            <div class="diff-tools-right">
              <span class="diff-file-counts">
                <span class="diff-count-add">+${Number(additions)}</span>
                <span class="diff-count-del">-${Number(deletions)}</span>
              </span>
              <span class="diff-tools-lines">${lineCount} 行</span>
            </div>
          </div>
          ${bodyHtml}
        </section>
      `);
    }

    return `<div class="diff-code" role="region" aria-label="${mode === 'split' ? 'Split Diff' : 'Unified Diff'}">${cards.join('')}</div>`;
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
   *     viewMode?: 'unified' | 'split',
   *     wrapLines?: boolean,
   *     collapsedFiles?: Record<string, boolean>,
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
    const viewMode = diffState.viewMode === 'split' ? 'split' : 'unified';
    const wrapLines = Boolean(diffState.wrapLines);
    const collapsedFiles = diffState.collapsedFiles && typeof diffState.collapsedFiles === 'object'
      ? diffState.collapsedFiles
      : {};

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
      const fileMetaMap = {};
      for (const file of files) {
        if (file && file.path) {
          fileMetaMap[file.path] = file;
        }
      }

      parts.push(`
        <div class="diff-summary-bar">
          <div class="diff-summary-left">
            ${data.branch ? `<span class="badge badge-neutral">${escapeHtml(data.branch)}</span>` : ''}
            <span class="diff-stat-text">${Number(summary.filesChanged || files.length)} 个文件</span>
            <span class="diff-stat-grid">
              <span class="diff-count-add">+${Number(summary.additions || 0)}</span>
              <span class="diff-count-del">-${Number(summary.deletions || 0)}</span>
            </span>
          </div>
          <div class="diff-summary-controls">
            <div class="diff-view-toggle" role="group" aria-label="Diff 视图模式">
              <button type="button" class="diff-mode-btn${viewMode === 'unified' ? ' is-active' : ''}" data-action="set-diff-view-mode" data-mode="unified">单栏</button>
              <button type="button" class="diff-mode-btn${viewMode === 'split' ? ' is-active' : ''}" data-action="set-diff-view-mode" data-mode="split">双栏</button>
            </div>
            <button type="button" class="diff-tool-btn${wrapLines ? ' is-active' : ''}" data-action="toggle-diff-wrap">折行</button>
            ${data.truncated ? '<span class="badge badge-warn">内容已截断</span>' : ''}
          </div>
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
          ${renderUnifiedDiffHtml(data.diff || '', {
            activeFilePath: diffState.selectedFilePath,
            viewMode,
            wrapLines,
            collapsedFiles,
            fileMetaMap,
          })}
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
    parseUnifiedDiffFiles,
    renderUnifiedDiffHtml,
    renderDiffDrawerHtml,
  });
})(typeof window !== 'undefined' ? window : globalThis);
