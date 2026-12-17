/**
 * Zero-dependency XSS-safe Markdown renderer with GFM tables and inline file/dir chips.
 * All arbitrary strings are strictly HTML-escaped before any structural formatting.
 */
((global) => {
  'use strict';

const HTML_ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

const CODE_BLOCK_TOKEN_RE = /\u0000CB_(\d+)\u0000/g;

const COPY_TABLE_ICON = '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="5.25" y="5.25" width="8" height="8" rx="1.4"/><path d="M10.75 5.25V3.5a1.25 1.25 0 0 0-1.25-1.25h-6A1.25 1.25 0 0 0 2.25 3.5v6A1.25 1.25 0 0 0 3.5 10.75h1.75"/></svg>';

/**
 * Escape HTML special characters in untrusted text.
 * @param {unknown} value
 * @returns {string}
 */
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

/**
 * Validate that a URL uses http:// or https:// only and has no unsafe characters.
 * Returns normalized href or null.
 * @param {string} rawUrl
 * @returns {string | null}
 */
function sanitizeHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u0020"'<>]/.test(trimmed)) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Detect safe local file/directory targets from Markdown links (never allows javascript:/data:/etc.).
 * @param {string} rawTarget
 * @returns {{ path: string, lineRef: string, isDirHint: boolean } | null}
 */
function parseLocalFileTarget(rawTarget) {
  if (typeof rawTarget !== 'string') return null;
  const trimmed = rawTarget.trim();
  if (!trimmed || /[\u0000-\u001f"'<>]/.test(trimmed)) return null;

  let pathStr = trimmed;
  let lineRef = '';

  if (/^file:\/\//i.test(trimmed)) {
    const hashIdx = trimmed.indexOf('#');
    const basePart = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    if (hashIdx >= 0) {
      lineRef = trimmed.slice(hashIdx + 1);
    }
    pathStr = basePart.replace(/^file:\/\//i, '');
    try {
      pathStr = decodeURIComponent(pathStr);
    } catch {
      // keep raw path if malformed percent-encoding
    }
  } else {
    // Reject any non-http(s), non-file URI scheme (e.g. javascript:, data:, vbscript:, mailto:)
    // Allow Windows drive letters like C:\ or C:/
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !/^[a-zA-Z]:[\\/]/.test(trimmed)) {
      return null;
    }
    const hashIdx = trimmed.indexOf('#');
    if (hashIdx > 0) {
      pathStr = trimmed.slice(0, hashIdx);
      lineRef = trimmed.slice(hashIdx + 1);
    }
    const looksLikePath =
      pathStr.startsWith('/')
      || pathStr.startsWith('~/')
      || pathStr.startsWith('./')
      || pathStr.startsWith('../')
      || /^[a-zA-Z]:[\\/]/.test(pathStr)
      || pathStr.includes('/')
      || /^\.[a-zA-Z0-9._-]+$/.test(pathStr)
      || /\.[a-zA-Z0-9]{1,10}$/.test(pathStr);
    if (!looksLikePath) return null;
  }

  if (!pathStr) return null;
  const isDirHint = pathStr.endsWith('/') || pathStr.endsWith('\\');
  return { path: pathStr, lineRef, isDirHint };
}

function getFileIconSpec(name, isDir) {
  const lower = String(name || '').toLowerCase();
  if (isDir) {
    return {
      cls: 'is-dir',
      svg: '<svg class="md-file-svg" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4.4A1.4 1.4 0 0 1 3.4 3h2.7l1.3 1.4h5.2A1.4 1.4 0 0 1 14 5.8v5.8A1.4 1.4 0 0 1 12.6 13H3.4A1.4 1.4 0 0 1 2 11.6z"/></svg>',
    };
  }
  if (/\.(md|mdx|markdown)$/.test(lower)) {
    return { cls: 'is-md', badge: 'M↓' };
  }
  if (/\.(js|mjs|cjs|jsx)$/.test(lower)) {
    return { cls: 'is-js', badge: 'JS' };
  }
  if (/\.(ts|mts|cts|tsx)$/.test(lower)) {
    return { cls: 'is-ts', badge: 'TS' };
  }
  if (/\.(json|jsonc|json5)$/.test(lower)) {
    return { cls: 'is-json', badge: '{}' };
  }
  if (/\.toml$/.test(lower)) {
    return { cls: 'is-toml', badge: '[T]' };
  }
  if (/\.(ya?ml)$/.test(lower)) {
    return { cls: 'is-yaml', badge: 'Y' };
  }
  if (/\.(sh|bash|zsh|fish)$/.test(lower) || /^\.(bashrc|zshrc|profile|bash_profile|zprofile)$/.test(lower)) {
    return { cls: 'is-shell', badge: '$_' };
  }
  if (/\.py$/.test(lower)) {
    return { cls: 'is-py', badge: 'PY' };
  }
  if (/\.(css|scss|less)$/.test(lower)) {
    return { cls: 'is-css', badge: '#' };
  }
  if (/\.html?$/.test(lower)) {
    return { cls: 'is-html', badge: '<>' };
  }
  return {
    cls: 'is-file',
    svg: '<svg class="md-file-svg" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.25h5l3 3v8.5A1.25 1.25 0 0 1 10.75 15h-6.5A1.25 1.25 0 0 1 3 13.75v-10.25A1.25 1.25 0 0 1 4.25 2.25z"/><path d="M9 2.25v3h3"/></svg>',
  };
}

function renderFileChipHtml(labelText, parsedTarget) {
  const cleanLabel = String(labelText || '').trim();
  const normPath = parsedTarget.path.replace(/\\/g, '/').replace(/\/+$/, '');
  const pathParts = normPath.split('/').filter(Boolean);
  const pathBase = pathParts[pathParts.length - 1] || normPath;

  let displayName = cleanLabel || pathBase;
  let displayParent = '';

  if (cleanLabel.includes('/')) {
    const cleanNorm = cleanLabel.replace(/\\/g, '/').replace(/\/+$/, '');
    const parts = cleanNorm.split('/').filter(Boolean);
    if (parts.length >= 2) {
      displayName = parts[parts.length - 1];
      displayParent = parts.slice(-3, -1).join('/');
    }
  }

  const baseForKind = displayName || pathBase;
  const hasKnownExt = /\.[a-zA-Z0-9]{1,10}$/.test(baseForKind) && !/^\.[a-zA-Z0-9_-]+$/.test(baseForKind);
  const isKnownDotFile = /^\.(bashrc|zshrc|profile|bash_profile|zprofile|gitignore|npmrc|env|editorconfig)$/i.test(baseForKind);
  const isDir = parsedTarget.isDirHint || (!hasKnownExt && !isKnownDotFile && (/^\.[a-zA-Z0-9_-]+$/.test(baseForKind) || displayParent !== ''));

  const iconSpec = getFileIconSpec(baseForKind, isDir);
  const iconHtml = iconSpec.svg
    ? `<span class="md-file-icon ${iconSpec.cls}" aria-hidden="true">${iconSpec.svg}</span>`
    : `<span class="md-file-icon md-file-badge ${iconSpec.cls}" aria-hidden="true">${escapeHtml(iconSpec.badge)}</span>`;

  const copyTarget = parsedTarget.lineRef ? `${parsedTarget.path}#${parsedTarget.lineRef}` : parsedTarget.path;
  const parentHtml = displayParent
    ? `<span class="md-file-parent"> · ${escapeHtml(displayParent)}</span>`
    : '';

  return (
    `<button type="button" class="md-file-chip" data-copy-path="${escapeHtml(copyTarget)}" title="点击复制路径: ${escapeHtml(copyTarget)}">`
    + iconHtml
    + `<span class="md-file-name">${escapeHtml(displayName)}</span>`
    + parentHtml
    + `</button>`
  );
}

function renderCodeBlockHtml(lang, code) {
  const safeLang = String(lang || '').replace(/[^a-zA-Z0-9_+#.-]/g, '').slice(0, 32);
  const label = safeLang ? escapeHtml(safeLang) : 'code';
  return (
    `<div class="md-code-block">`
    + `<div class="md-code-header">`
    + `<span class="md-code-lang">${label}</span>`
    + `<button type="button" class="md-copy-btn" data-copy-code title="复制代码">复制</button>`
    + `</div>`
    + `<pre><code>${escapeHtml(code)}</code></pre>`
    + `</div>`
  );
}

/**
 * Render inline markdown safely from a raw (unescaped) single-line or paragraph string.
 * @param {string} raw
 * @param {string[]} inlineTokens
 * @returns {string}
 */
function formatInline(raw, inlineTokens) {
  const inlineCodeRawMap = new Map();
  const allocToken = (html, rawCode = null) => {
    const idx = inlineTokens.length;
    inlineTokens.push(html);
    if (rawCode !== null) {
      inlineCodeRawMap.set(idx, rawCode);
    }
    return `\u0000IN_${idx}\u0000`;
  };

  // 1. Extract inline code spans first so inner markdown/HTML is untouched and escaped.
  let text = raw.replace(/`([^`\n]+)`/g, (_m, inner) => {
    return allocToken(`<code class="md-inline-code">${escapeHtml(inner)}</code>`, inner);
  });

  // 2. Extract Markdown links [label](url):
  //    - http(s):// -> safe external <a>
  //    - file:// or local path -> rich Antigravity-style inline file chip (no unsafe href)
  text = text.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (full, label, rawUrl) => {
    const safeHref = sanitizeHttpUrl(rawUrl);
    if (safeHref) {
      const formattedLabel = formatBasicInline(escapeHtml(label));
      return allocToken(
        `<a class="md-link" href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${formattedLabel}</a>`,
      );
    }

    const localTarget = parseLocalFileTarget(rawUrl);
    if (localTarget) {
      let plainLabel = label;
      const singleTokenMatch = label.trim().match(/^\u0000IN_(\d+)\u0000$/);
      if (singleTokenMatch && inlineCodeRawMap.has(Number(singleTokenMatch[1]))) {
        plainLabel = inlineCodeRawMap.get(Number(singleTokenMatch[1]));
      }
      return allocToken(renderFileChipHtml(plainLabel, localTarget));
    }

    return full;
  });

  // 3. Autolink bare http(s):// URLs outside already tokenized spans.
  text = text.replace(/(^|[\s(])(https?:\/\/[^\s<>()]+)(?=$|[\s).,;:!?\]])/g, (full, prefix, rawUrl) => {
    const safeHref = sanitizeHttpUrl(rawUrl);
    if (!safeHref) return full;
    return `${prefix}${allocToken(
      `<a class="md-link" href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(rawUrl)}</a>`,
    )}`;
  });

  // 4. Escape ALL remaining text before applying bold/italic/strike HTML tags.
  let escaped = formatBasicInline(escapeHtml(text));

  // 5. Restore safe tokenized inline elements.
  escaped = escaped.replace(/\u0000IN_(\d+)\u0000/g, (_m, idx) => inlineTokens[Number(idx)] ?? '');
  return escaped;
}

function formatBasicInline(escapedText) {
  return escapedText
    .replace(/\*\*([^\n*](?:[^\n]*?[^\n*])?)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^\n_](?:[^\n]*?[^\n_])?)__/g, '<strong>$1</strong>')
    .replace(/~~([^\n~](?:[^\n]*?[^\n~])?)~~/g, '<del>$1</del>')
    .replace(/(^|[^\w*])\*([^\s*](?:[^\n]*?[^\s*])?)\*(?=[^\w*]|$)/g, '$1<em>$2</em>');
}

function splitTableRow(line) {
  let trimmed = String(line || '').trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  const cells = [];
  let current = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableSeparator(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed.includes('|') && !/^:?-{3,}:?$/.test(trimmed)) return null;
  const cells = splitTableRow(trimmed);
  if (cells.length === 0) return null;
  const aligns = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    if (cell.startsWith(':') && cell.endsWith(':')) aligns.push('center');
    else if (cell.endsWith(':')) aligns.push('right');
    else aligns.push('left');
  }
  return aligns;
}

function renderTableHtml(headerCells, aligns, bodyRows, inlineTokens) {
  const colCount = Math.max(headerCells.length, aligns.length);
  const thHtml = Array.from({ length: colCount }, (_v, idx) => {
    const align = aligns[idx] || 'left';
    const alignAttr = align !== 'left' ? ` style="text-align:${align}"` : '';
    return `<th${alignAttr}>${formatInline(headerCells[idx] || '', inlineTokens)}</th>`;
  }).join('');

  const tbodyHtml = bodyRows.map((row) => {
    const tds = Array.from({ length: colCount }, (_v, idx) => {
      const align = aligns[idx] || 'left';
      const alignAttr = align !== 'left' ? ` style="text-align:${align}"` : '';
      return `<td${alignAttr}>${formatInline(row[idx] || '', inlineTokens)}</td>`;
    }).join('');
    return `<tr>${tds}</tr>`;
  }).join('');

  return (
    `<div class="md-table-wrap">`
    + `<div class="md-table-scroll">`
    + `<table class="md-table"><thead><tr>${thHtml}</tr></thead><tbody>${tbodyHtml}</tbody></table>`
    + `</div>`
    + `<div class="md-table-footer">`
    + `<button type="button" class="md-table-copy-btn" data-copy-table title="复制表格">${COPY_TABLE_ICON}</button>`
    + `</div>`
    + `</div>`
  );
}

/**
 * Render Markdown safely to HTML.
 * Guarantees no unescaped arbitrary HTML or unsafe URI schemes can survive.
 * @param {unknown} input
 * @returns {string}
 */
function renderMarkdown(input) {
  const normalized = String(input ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '');

  if (!normalized.trim()) {
    return '';
  }

  const codeBlocks = [];
  const inlineTokens = [];

  const reserveCodeBlock = (lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(renderCodeBlockHtml(lang, code.replace(/\n$/, '')));
    return `\n\u0000CB_${idx}\u0000\n`;
  };

  // Extract closed fenced code blocks ```lang ... ```
  let body = normalized.replace(/```([^\n`]*)\n([\s\S]*?)```(?:\n|$)/g, (_m, lang, code) => {
    return reserveCodeBlock(lang, code);
  });

  // Handle streaming unclosed fenced code block at the end of output.
  body = body.replace(/```([^\n`]*)\n([\s\S]*)$/g, (_m, lang, code) => {
    return reserveCodeBlock(lang, code);
  });

  const lines = body.split('\n');
  const out = [];
  let paragraphLines = [];
  let listType = null; // 'ul' | 'ol' | null
  let listItems = [];
  let quoteLines = [];

  const flushParagraph = () => {
    if (!paragraphLines.length) return;
    const html = paragraphLines.map((line) => formatInline(line, inlineTokens)).join('<br>');
    out.push(`<p>${html}</p>`);
    paragraphLines = [];
  };

  const flushList = () => {
    if (!listType || !listItems.length) return;
    const itemsHtml = listItems
      .map((item) => `<li>${formatInline(item, inlineTokens)}</li>`)
      .join('');
    out.push(`<${listType}>${itemsHtml}</${listType}>`);
    listType = null;
    listItems = [];
  };

  const flushQuote = () => {
    if (!quoteLines.length) return;
    const html = quoteLines.map((line) => formatInline(line, inlineTokens)).join('<br>');
    out.push(`<blockquote>${html}</blockquote>`);
    quoteLines = [];
  };

  const flushAll = () => {
    flushParagraph();
    flushList();
    flushQuote();
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      flushAll();
      continue;
    }

    const cbMatch = trimmed.match(/^\u0000CB_(\d+)\u0000$/);
    if (cbMatch) {
      flushAll();
      out.push(codeBlocks[Number(cbMatch[1])] ?? '');
      continue;
    }

    // GFM Pipe Table detection (header row + separator row)
    if (trimmed.includes('|') && i + 1 < lines.length) {
      const aligns = parseTableSeparator(lines[i + 1]);
      if (aligns && aligns.length > 0) {
        const headerCells = splitTableRow(line);
        if (headerCells.length > 0) {
          flushAll();
          const bodyRows = [];
          let j = i + 2;
          while (j < lines.length) {
            const rowLine = lines[j];
            const rowTrimmed = rowLine.trim();
            if (!rowTrimmed || !rowTrimmed.includes('|') || /^\u0000CB_(\d+)\u0000$/.test(rowTrimmed)) {
              break;
            }
            bodyRows.push(splitTableRow(rowLine));
            j += 1;
          }
          out.push(renderTableHtml(headerCells, aligns, bodyRows, inlineTokens));
          i = j - 1;
          continue;
        }
      }
    }

    const headingMatch = line.match(/^\s{0,3}(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      flushAll();
      const level = Math.min(6, Math.max(1, headingMatch[1].length));
      out.push(`<h${level}>${formatInline(headingMatch[2], inlineTokens)}</h${level}>`);
      continue;
    }

    if (/^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flushAll();
      out.push('<hr>');
      continue;
    }

    const quoteMatch = line.match(/^\s{0,3}>\s?(.*)$/);
    if (quoteMatch) {
      flushParagraph();
      flushList();
      quoteLines.push(quoteMatch[1]);
      continue;
    }

    const ulMatch = line.match(/^\s{0,3}[-*+]\s+(.+)$/);
    if (ulMatch) {
      flushParagraph();
      flushQuote();
      if (listType !== 'ul') {
        flushList();
        listType = 'ul';
      }
      listItems.push(ulMatch[1]);
      continue;
    }

    const olMatch = line.match(/^\s{0,3}\d+\.\s+(.+)$/);
    if (olMatch) {
      flushParagraph();
      flushQuote();
      if (listType !== 'ol') {
        flushList();
        listType = 'ol';
      }
      listItems.push(olMatch[1]);
      continue;
    }

    flushList();
    flushQuote();
    paragraphLines.push(line);
  }

  flushAll();

  return out.join('\n').replace(CODE_BLOCK_TOKEN_RE, (_m, idx) => codeBlocks[Number(idx)] ?? '');
}

global.CodexDeck = Object.assign(global.CodexDeck || {}, {
  escapeHtml,
  sanitizeHttpUrl,
  renderMarkdown,
});
})(typeof window !== 'undefined' ? window : globalThis);
