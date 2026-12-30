/**
 * Zero-dependency XSS-safe Markdown renderer with syntax highlighting,
 * GFM tables, task lists, nested lists, callouts, and inline file/dir chips.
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
const HIGHLIGHT_MAX_CHARS = 60000;
const HIGHLIGHT_MAX_LINES = 800;
const CODE_FOLD_THRESHOLD = 36;
const MAX_LIST_DEPTH = 3; // 0..3 => 4 nested levels

const COPY_TABLE_ICON = '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="5.25" y="5.25" width="8" height="8" rx="1.4"/><path d="M10.75 5.25V3.5a1.25 1.25 0 0 0-1.25-1.25h-6A1.25 1.25 0 0 0 2.25 3.5v6A1.25 1.25 0 0 0 3.5 10.75h1.75"/></svg>';

const CALLOUT_SPECS = {
  note: {
    title: '说明',
    icon: '<svg class="md-callout-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 7v4"/><path d="M8 4.8h.01"/></svg>',
  },
  tip: {
    title: '提示',
    icon: '<svg class="md-callout-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M6.2 12.2h3.6M6.8 14h2.4M8 2a4 4 0 0 0-2.2 7.3c.5.4.9 1 1 1.7h2.4c.1-.7.5-1.3 1-1.7A4 4 0 0 0 8 2z"/></svg>',
  },
  important: {
    title: '重要',
    icon: '<svg class="md-callout-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3.5A1.5 1.5 0 0 1 4 2h8a1.5 1.5 0 0 1 1.5 1.5v7A1.5 1.5 0 0 1 12 12H6l-3.5 2.5z"/><path d="M8 5v3"/><path d="M8 10h.01"/></svg>',
  },
  warning: {
    title: '注意',
    icon: '<svg class="md-callout-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.2 14.2 13H1.8z"/><path d="M8 6.2v3.3"/><path d="M8 11.4h.01"/></svg>',
  },
  caution: {
    title: '警告',
    icon: '<svg class="md-callout-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.4 2h5.2L14 5.4v5.2L10.6 14H5.4L2 10.6V5.4z"/><path d="M8 5.2v3.5"/><path d="M8 10.9h.01"/></svg>',
  },
};

const LANG_ALIASES = {
  js: 'js',
  javascript: 'js',
  mjs: 'js',
  cjs: 'js',
  jsx: 'js',
  ts: 'ts',
  typescript: 'ts',
  mts: 'ts',
  cts: 'ts',
  tsx: 'ts',
  py: 'py',
  python: 'py',
  sh: 'sh',
  bash: 'sh',
  zsh: 'sh',
  shell: 'sh',
  fish: 'sh',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'toml',
  ini: 'toml',
  html: 'html',
  xml: 'html',
  svg: 'html',
  css: 'css',
  scss: 'css',
  less: 'css',
  sql: 'sql',
  go: 'go',
  golang: 'go',
  rs: 'rs',
  rust: 'rs',
  c: 'cstyle',
  cpp: 'cstyle',
  cc: 'cstyle',
  h: 'cstyle',
  hpp: 'cstyle',
  java: 'cstyle',
  cs: 'cstyle',
  kt: 'cstyle',
  diff: 'diff',
  patch: 'diff',
};

const KEYWORDS = {
  js: new Set([
    'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
    'debugger', 'default', 'delete', 'do', 'else', 'export', 'extends',
    'finally', 'for', 'from', 'function', 'get', 'if', 'import', 'in',
    'instanceof', 'let', 'new', 'of', 'return', 'set', 'static', 'super',
    'switch', 'this', 'throw', 'try', 'typeof', 'var', 'void', 'while', 'with',
    'yield', 'as',
  ]),
  ts: new Set([
    'abstract', 'as', 'async', 'await', 'break', 'case', 'catch', 'class',
    'const', 'continue', 'debugger', 'declare', 'default', 'delete', 'do',
    'else', 'enum', 'export', 'extends', 'finally', 'for', 'from', 'function',
    'get', 'if', 'implements', 'import', 'in', 'infer', 'instanceof',
    'interface', 'is', 'keyof', 'let', 'namespace', 'new', 'of', 'override',
    'private', 'protected', 'public', 'readonly', 'return', 'satisfies', 'set',
    'static', 'super', 'switch', 'this', 'throw', 'try', 'type', 'typeof',
    'var', 'void', 'while', 'with', 'yield',
  ]),
  py: new Set([
    'and', 'as', 'assert', 'async', 'await', 'break', 'case', 'class',
    'continue', 'def', 'del', 'elif', 'else', 'except', 'finally', 'for',
    'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'match',
    'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with',
    'yield',
  ]),
  sh: new Set([
    'if', 'then', 'elif', 'else', 'fi', 'for', 'in', 'do', 'done', 'while',
    'until', 'case', 'esac', 'function', 'return', 'exit', 'export', 'local',
    'readonly', 'unset', 'set', 'source', 'eval', 'exec', 'trap', 'shift',
    'echo', 'printf', 'cd', 'ls', 'mkdir', 'rm', 'cp', 'mv', 'cat', 'grep',
    'sed', 'awk', 'find', 'curl', 'git', 'npm', 'node', 'python', 'python3',
    'sudo', 'chmod', 'chown', 'tar', 'jq',
  ]),
  go: new Set([
    'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else',
    'fallthrough', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface',
    'map', 'package', 'range', 'return', 'select', 'struct', 'switch', 'type',
    'var',
  ]),
  rs: new Set([
    'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn',
    'else', 'enum', 'extern', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop',
    'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self',
    'static', 'struct', 'super', 'trait', 'type', 'unsafe', 'use', 'where',
    'while',
  ]),
  cstyle: new Set([
    'abstract', 'auto', 'break', 'case', 'catch', 'class', 'const', 'constexpr',
    'continue', 'default', 'delete', 'do', 'else', 'enum', 'explicit', 'extern',
    'final', 'finally', 'for', 'friend', 'fun', 'goto', 'if', 'implements',
    'import', 'in', 'inline', 'interface', 'internal', 'namespace', 'new',
    'noexcept', 'object', 'operator', 'override', 'package', 'private',
    'protected', 'public', 'readonly', 'return', 'sealed', 'sizeof', 'static',
    'struct', 'super', 'switch', 'template', 'this', 'throw', 'throws', 'try',
    'typedef', 'typename', 'using', 'val', 'var', 'virtual', 'volatile', 'when',
    'while',
  ]),
  sql: new Set([
    'select', 'from', 'where', 'insert', 'into', 'values', 'update', 'set',
    'delete', 'create', 'table', 'index', 'view', 'drop', 'alter', 'add',
    'column', 'join', 'inner', 'left', 'right', 'full', 'outer', 'cross', 'on',
    'as', 'and', 'or', 'not', 'in', 'is', 'like', 'between', 'exists', 'group',
    'by', 'having', 'order', 'asc', 'desc', 'limit', 'offset', 'distinct',
    'union', 'all', 'case', 'when', 'then', 'else', 'end', 'primary', 'key',
    'foreign', 'references', 'unique', 'default', 'constraint', 'begin',
    'commit', 'rollback', 'transaction', 'with', 'returning', 'coalesce',
    'count', 'sum', 'avg', 'min', 'max',
  ]),
};

const LITERALS = {
  js: new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity']),
  ts: new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity']),
  py: new Set(['True', 'False', 'None']),
  sh: new Set(['true', 'false']),
  go: new Set(['true', 'false', 'nil', 'iota']),
  rs: new Set(['true', 'false']),
  cstyle: new Set(['true', 'false', 'null', 'nullptr', 'NULL']),
  sql: new Set(['true', 'false', 'null']),
};

const BUILTIN_TYPES = {
  ts: new Set(['any', 'bigint', 'boolean', 'never', 'number', 'object', 'string', 'symbol', 'unknown']),
  py: new Set([
    'int', 'str', 'float', 'bool', 'list', 'dict', 'set', 'tuple', 'bytes',
    'object', 'Optional', 'List', 'Dict', 'Tuple', 'Set', 'Union', 'Any',
  ]),
  go: new Set([
    'bool', 'byte', 'complex64', 'complex128', 'error', 'float32', 'float64',
    'int', 'int8', 'int16', 'int32', 'int64', 'rune', 'string', 'uint', 'uint8',
    'uint16', 'uint32', 'uint64', 'uintptr', 'any',
  ]),
  rs: new Set([
    'bool', 'char', 'f32', 'f64', 'i8', 'i16', 'i32', 'i64', 'i128', 'isize',
    'str', 'String', 'Option', 'Result', 'Vec', 'Box', 'Rc', 'Arc', 'u8', 'u16',
    'u32', 'u64', 'u128', 'usize',
  ]),
  cstyle: new Set([
    'bool', 'boolean', 'byte', 'char', 'double', 'float', 'int', 'long',
    'short', 'signed', 'size_t', 'string', 'unsigned', 'void', 'Int', 'Long',
    'Double', 'Float', 'Boolean', 'String', 'Unit', 'Any',
  ]),
  sql: new Set([
    'int', 'integer', 'bigint', 'smallint', 'text', 'varchar', 'char',
    'boolean', 'bool', 'date', 'timestamp', 'datetime', 'float', 'double',
    'decimal', 'numeric', 'blob', 'json', 'jsonb', 'uuid',
  ]),
};

/**
 * Escape HTML special characters in untrusted text.
 * @param {unknown} value
 * @returns {string}
 */
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

function wrapToken(cls, raw) {
  if (!raw) return '';
  if (!cls) return escapeHtml(raw);
  if (!raw.includes('\n')) {
    return `<span class="${cls}">${escapeHtml(raw)}</span>`;
  }
  return raw
    .split('\n')
    .map((part) => (part ? `<span class="${cls}">${escapeHtml(part)}</span>` : ''))
    .join('\n');
}

function normalizeHighlightLang(lang) {
  const key = String(lang || '').trim().toLowerCase().split(/\s+/)[0];
  return LANG_ALIASES[key] || '';
}

function getDiffLineClass(line) {
  if (line.startsWith('@@')) return 'is-diff-hunk';
  if (
    line.startsWith('diff --git')
    || line.startsWith('index ')
    || line.startsWith('--- ')
    || line.startsWith('+++ ')
    || line === '---'
    || line === '+++'
    || line.startsWith('new file mode ')
    || line.startsWith('deleted file mode ')
    || line.startsWith('rename from ')
    || line.startsWith('rename to ')
    || line.startsWith('old mode ')
    || line.startsWith('new mode ')
  ) {
    return 'is-diff-meta';
  }
  if (line.startsWith('+') && !line.startsWith('+++')) return 'is-diff-add';
  if (line.startsWith('-') && !line.startsWith('---')) return 'is-diff-del';
  return '';
}

function isIdentStart(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdentPart(ch) {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90)
    || (c >= 97 && c <= 122)
    || (c >= 48 && c <= 57)
    || c === 95
    || c === 36
  );
}

function isDigit(ch) {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function isPascalCase(word) {
  return word.length >= 2 && /^[A-Z][a-zA-Z0-9]*[a-z][a-zA-Z0-9]*$/.test(word);
}

function countLinesFast(text) {
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function readQuoted(code, start, quote, allowEscape) {
  let i = start + 1;
  const len = code.length;
  while (i < len) {
    const ch = code[i];
    if (allowEscape && ch === '\\') {
      i += 2;
      continue;
    }
    if (quote === "'" && !allowEscape && ch === "'" && code[i + 1] === "'") {
      // SQL doubled single-quote escape
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    if (quote !== '`' && ch === '\n') {
      return i;
    }
    i += 1;
  }
  return len;
}

function readTripleQuoted(code, start, quote) {
  const delim = quote + quote + quote;
  let i = start + 3;
  const len = code.length;
  while (i < len) {
    if (code[i] === '\\') {
      i += 2;
      continue;
    }
    if (code.startsWith(delim, i)) {
      return i + 3;
    }
    i += 1;
  }
  return len;
}

function readNumberEnd(code, start) {
  let i = start;
  const len = code.length;
  if (code[i] === '0' && i + 1 < len && /[xXbBoO]/.test(code[i + 1])) {
    i += 2;
    while (i < len && /[0-9a-fA-F_]/.test(code[i])) i += 1;
    if (i < len && code[i] === 'n') i += 1;
    return i;
  }
  while (i < len && /[0-9_]/.test(code[i])) i += 1;
  if (i < len && code[i] === '.' && i + 1 < len && isDigit(code[i + 1])) {
    i += 1;
    while (i < len && /[0-9_]/.test(code[i])) i += 1;
  }
  if (i < len && (code[i] === 'e' || code[i] === 'E')) {
    let j = i + 1;
    if (j < len && (code[j] === '+' || code[j] === '-')) j += 1;
    if (j < len && isDigit(code[j])) {
      i = j;
      while (i < len && /[0-9_]/.test(code[i])) i += 1;
    }
  }
  if (i < len && code[i] === 'n') i += 1;
  return i;
}

function nextNonSpaceChar(code, idx) {
  let i = idx;
  while (i < code.length && (code[i] === ' ' || code[i] === '\t')) i += 1;
  return i < code.length ? code[i] : '';
}

function highlightCodeLike(code, lang) {
  const kwSet = KEYWORDS[lang] || new Set();
  const litSet = LITERALS[lang] || new Set();
  const tySet = BUILTIN_TYPES[lang] || new Set();
  const isSql = lang === 'sql';
  const isPy = lang === 'py';
  const isJsTs = lang === 'js' || lang === 'ts';
  const isGo = lang === 'go';
  const isRs = lang === 'rs';
  const isCstyle = lang === 'cstyle';

  const out = [];
  let plainStart = 0;
  const len = code.length;
  let i = 0;

  const flushPlain = (end) => {
    if (end > plainStart) {
      out.push(escapeHtml(code.slice(plainStart, end)));
    }
  };

  while (i < len) {
    const ch = code[i];
    const next = code[i + 1] || '';

    // Line comments
    if ((isPy && ch === '#') || (isSql && ch === '-' && next === '-') || ((isJsTs || isGo || isRs || isCstyle) && ch === '/' && next === '/')) {
      flushPlain(i);
      const nl = code.indexOf('\n', i);
      const end = nl >= 0 ? nl : len;
      out.push(wrapToken('hl-cm', code.slice(i, end)));
      i = end;
      plainStart = i;
      continue;
    }

    // Block comments
    if ((isJsTs || isGo || isRs || isCstyle || isSql) && ch === '/' && next === '*') {
      flushPlain(i);
      const close = code.indexOf('*/', i + 2);
      const end = close >= 0 ? close + 2 : len;
      out.push(wrapToken('hl-cm', code.slice(i, end)));
      i = end;
      plainStart = i;
      continue;
    }

    // C-style preprocessor directive at line start
    if (isCstyle && ch === '#' && (i === 0 || code[i - 1] === '\n' || /^[ \t]+$/.test(code.slice(code.lastIndexOf('\n', i - 1) + 1, i)))) {
      const m = code.slice(i).match(/^#[ \t]*[a-zA-Z_][a-zA-Z0-9_]*/);
      if (m) {
        flushPlain(i);
        out.push(wrapToken('hl-kw', m[0]));
        i += m[0].length;
        plainStart = i;
        continue;
      }
    }

    // Decorators / Rust attributes
    if ((isJsTs || isPy) && ch === '@' && next && /[a-zA-Z_]/.test(next)) {
      const m = code.slice(i).match(/^@[a-zA-Z_][a-zA-Z0-9_.]*/);
      if (m) {
        flushPlain(i);
        out.push(wrapToken('hl-var', m[0]));
        i += m[0].length;
        plainStart = i;
        continue;
      }
    }

    if (isRs && ch === '#' && (next === '[' || (next === '!' && code[i + 2] === '['))) {
      const close = code.indexOf(']', i);
      const end = close >= 0 ? close + 1 : len;
      flushPlain(i);
      out.push(wrapToken('hl-var', code.slice(i, end)));
      i = end;
      plainStart = i;
      continue;
    }

    // Python prefixed strings (r"", f"", b"", u"", triple quotes)
    if (isPy && /[rRbBfFuU]/.test(ch) && (next === '"' || next === "'")) {
      flushPlain(i);
      const quote = next;
      const isTriple = code.startsWith(quote + quote + quote, i + 1);
      const end = isTriple ? readTripleQuoted(code, i + 1, quote) : readQuoted(code, i + 1, quote, true);
      out.push(wrapToken('hl-str', code.slice(i, end)));
      i = end;
      plainStart = i;
      continue;
    }

    // Strings
    if (ch === '"' || ch === "'" || ((isJsTs || isGo) && ch === '`')) {
      flushPlain(i);
      if (isPy && (ch === '"' || ch === "'") && code.startsWith(ch + ch + ch, i)) {
        const end = readTripleQuoted(code, i, ch);
        out.push(wrapToken('hl-str', code.slice(i, end)));
        i = end;
        plainStart = i;
        continue;
      }
      if (isRs && ch === "'" && next && /[a-zA-Z_]/.test(next) && code[i + 2] !== "'") {
        // Rust lifetime 'a
        const m = code.slice(i).match(/^'[a-zA-Z_][a-zA-Z0-9_]*/);
        if (m) {
          out.push(wrapToken('hl-var', m[0]));
          i += m[0].length;
          plainStart = i;
          continue;
        }
      }
      const allowEscape = !(isGo && ch === '`') && !(isSql && ch === "'");
      const end = readQuoted(code, i, ch, allowEscape);
      out.push(wrapToken('hl-str', code.slice(i, end)));
      i = end;
      plainStart = i;
      continue;
    }

    // Numbers
    if (isDigit(ch) && (i === 0 || !isIdentPart(code[i - 1]))) {
      flushPlain(i);
      const end = readNumberEnd(code, i);
      out.push(wrapToken('hl-num', code.slice(i, end)));
      i = end;
      plainStart = i;
      continue;
    }

    // Identifiers
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < len && isIdentPart(code[end])) end += 1;
      const word = code.slice(i, end);
      const lookup = isSql ? word.toLowerCase() : word;
      let cls = '';
      if (litSet.has(lookup)) {
        cls = 'hl-num';
      } else if (kwSet.has(lookup)) {
        cls = 'hl-kw';
      } else if (tySet.has(lookup)) {
        cls = 'hl-ty';
      } else if (!isSql && isPascalCase(word)) {
        cls = 'hl-ty';
      } else if (nextNonSpaceChar(code, end) === '(') {
        cls = 'hl-fn';
      }
      if (cls) {
        flushPlain(i);
        out.push(wrapToken(cls, word));
        plainStart = end;
      }
      i = end;
      continue;
    }

    i += 1;
  }

  flushPlain(len);
  return out.join('');
}

function highlightShell(code) {
  const kwSet = KEYWORDS.sh;
  const litSet = LITERALS.sh;
  const out = [];
  let plainStart = 0;
  const len = code.length;
  let i = 0;

  const flushPlain = (end) => {
    if (end > plainStart) {
      out.push(escapeHtml(code.slice(plainStart, end)));
    }
  };

  while (i < len) {
    const ch = code[i];
    const prev = i > 0 ? code[i - 1] : '\n';

    // Comment
    if (ch === '#' && (prev === '\n' || prev === ' ' || prev === '\t' || prev === ';' || prev === '|' || prev === '&')) {
      flushPlain(i);
      const nl = code.indexOf('\n', i);
      const end = nl >= 0 ? nl : len;
      out.push(wrapToken('hl-cm', code.slice(i, end)));
      i = end;
      plainStart = i;
      continue;
    }

    // Strings
    if (ch === "'" || ch === '"') {
      flushPlain(i);
      const end = readQuoted(code, i, ch, ch === '"');
      out.push(wrapToken('hl-str', code.slice(i, end)));
      i = end;
      plainStart = i;
      continue;
    }

    // Variables $VAR, ${VAR}, $1, $@
    if (ch === '$') {
      const m = code.slice(i).match(/^\$(?:\{[^}\n]+\}|[a-zA-Z_][a-zA-Z0-9_]*|[0-9@#?*!$])/);
      if (m) {
        flushPlain(i);
        out.push(wrapToken('hl-var', m[0]));
        i += m[0].length;
        plainStart = i;
        continue;
      }
    }

    // CLI flags --flag or -f
    if (ch === '-' && (prev === '\n' || prev === ' ' || prev === '\t' || prev === '(')) {
      const m = code.slice(i).match(/^--?[a-zA-Z][a-zA-Z0-9_-]*/);
      if (m) {
        flushPlain(i);
        out.push(wrapToken('hl-var', m[0]));
        i += m[0].length;
        plainStart = i;
        continue;
      }
    }

    // Numbers
    if (isDigit(ch) && (i === 0 || !/[a-zA-Z0-9_-]/.test(prev))) {
      const end = readNumberEnd(code, i);
      if (end >= len || !/[a-zA-Z0-9_-]/.test(code[end])) {
        flushPlain(i);
        out.push(wrapToken('hl-num', code.slice(i, end)));
        i = end;
        plainStart = i;
        continue;
      }
    }

    // Keywords / literals
    if (/[a-zA-Z_]/.test(ch) && (i === 0 || !/[a-zA-Z0-9_./-]/.test(prev))) {
      let end = i + 1;
      while (end < len && /[a-zA-Z0-9_-]/.test(code[end])) end += 1;
      const word = code.slice(i, end);
      const after = end < len ? code[end] : '';
      if (!/[./]/.test(after)) {
        if (litSet.has(word)) {
          flushPlain(i);
          out.push(wrapToken('hl-num', word));
          plainStart = end;
        } else if (kwSet.has(word)) {
          flushPlain(i);
          out.push(wrapToken('hl-kw', word));
          plainStart = end;
        }
      }
      i = end;
      continue;
    }

    i += 1;
  }

  flushPlain(len);
  return out.join('');
}

function highlightJson(code) {
  const out = [];
  let plainStart = 0;
  const len = code.length;
  let i = 0;

  const flushPlain = (end) => {
    if (end > plainStart) {
      out.push(escapeHtml(code.slice(plainStart, end)));
    }
  };

  while (i < len) {
    const ch = code[i];
    const next = code[i + 1] || '';

    if (ch === '/' && next === '/') {
      flushPlain(i);
      const nl = code.indexOf('\n', i);
      const end = nl >= 0 ? nl : len;
      out.push(wrapToken('hl-cm', code.slice(i, end)));
      i = end;
      plainStart = i;
      continue;
    }

    if (ch === '/' && next === '*') {
      flushPlain(i);
      const close = code.indexOf('*/', i + 2);
      const end = close >= 0 ? close + 2 : len;
      out.push(wrapToken('hl-cm', code.slice(i, end)));
      i = end;
      plainStart = i;
      continue;
    }

    if (ch === '"' || ch === "'") {
      flushPlain(i);
      const end = readQuoted(code, i, ch, true);
      const cls = nextNonSpaceChar(code, end) === ':' ? 'hl-key' : 'hl-str';
      out.push(wrapToken(cls, code.slice(i, end)));
      i = end;
      plainStart = i;
      continue;
    }

    if ((ch === '-' && isDigit(next)) || isDigit(ch)) {
      flushPlain(i);
      const numStart = ch === '-' ? i + 1 : i;
      const end = readNumberEnd(code, numStart);
      out.push(wrapToken('hl-num', code.slice(i, end)));
      i = end;
      plainStart = i;
      continue;
    }

    if (/[a-zA-Z]/.test(ch)) {
      let end = i + 1;
      while (end < len && /[a-zA-Z]/.test(code[end])) end += 1;
      const word = code.slice(i, end);
      if (word === 'true' || word === 'false' || word === 'null') {
        flushPlain(i);
        out.push(wrapToken('hl-num', word));
        plainStart = end;
      }
      i = end;
      continue;
    }

    i += 1;
  }

  flushPlain(len);
  return out.join('');
}

function highlightConfigValue(raw) {
  const out = [];
  let plainStart = 0;
  const len = raw.length;
  let i = 0;

  const flushPlain = (end) => {
    if (end > plainStart) out.push(escapeHtml(raw.slice(plainStart, end)));
  };

  while (i < len) {
    const ch = raw[i];
    const prev = i > 0 ? raw[i - 1] : ' ';

    if (ch === '#' && (prev === ' ' || prev === '\t')) {
      flushPlain(i);
      out.push(wrapToken('hl-cm', raw.slice(i)));
      return out.join('');
    }

    if (ch === '"' || ch === "'") {
      flushPlain(i);
      const end = readQuoted(raw, i, ch, ch === '"');
      out.push(wrapToken('hl-str', raw.slice(i, end)));
      i = end;
      plainStart = i;
      continue;
    }

    if ((ch === '&' || ch === '*') && i + 1 < len && /[a-zA-Z_]/.test(raw[i + 1])) {
      const m = raw.slice(i).match(/^[&*][a-zA-Z0-9_-]+/);
      if (m) {
        flushPlain(i);
        out.push(wrapToken('hl-var', m[0]));
        i += m[0].length;
        plainStart = i;
        continue;
      }
    }

    if ((ch === '-' && i + 1 < len && isDigit(raw[i + 1]) && /[\s[:,=]/.test(prev)) || (isDigit(ch) && /[\s[:,=]/.test(prev))) {
      const numStart = ch === '-' ? i + 1 : i;
      const end = readNumberEnd(raw, numStart);
      const after = end < len ? raw[end] : '';
      if (!after || /[\s,\]}#:]/.test(after)) {
        flushPlain(i);
        out.push(wrapToken('hl-num', raw.slice(i, end)));
        i = end;
        plainStart = i;
        continue;
      }
    }

    if (/[a-zA-Z~]/.test(ch) && /[\s[:,=]/.test(prev)) {
      const m = raw.slice(i).match(/^(true|false|null|yes|no|~)(?=$|[\s,\]}#])/i);
      if (m) {
        flushPlain(i);
        out.push(wrapToken('hl-num', m[0]));
        i += m[0].length;
        plainStart = i;
        continue;
      }
    }

    i += 1;
  }

  flushPlain(len);
  return out.join('');
}

function highlightYaml(code) {
  return code.split('\n').map((line) => {
    if (/^[ \t]*#/.test(line)) {
      return wrapToken('hl-cm', line);
    }
    const kvMatch = line.match(/^([ \t]*(?:-[ \t]+)?)("(?:\\.|[^"\\])*"|'[^']*'|[^:#\s][^:#]*?)([ \t]*:(?=[ \t]|$))(.*)$/);
    if (kvMatch) {
      return (
        escapeHtml(kvMatch[1])
        + wrapToken('hl-key', kvMatch[2])
        + escapeHtml(kvMatch[3])
        + highlightConfigValue(kvMatch[4])
      );
    }
    const listMatch = line.match(/^([ \t]*-[ \t]+)(.*)$/);
    if (listMatch) {
      return escapeHtml(listMatch[1]) + highlightConfigValue(listMatch[2]);
    }
    return highlightConfigValue(line);
  }).join('\n');
}

function highlightToml(code) {
  return code.split('\n').map((line) => {
    if (/^[ \t]*#/.test(line)) {
      return wrapToken('hl-cm', line);
    }
    const secMatch = line.match(/^([ \t]*)(\[\[?[^\]\n]+\]\]?)([ \t]*(?:#.*)?)$/);
    if (secMatch) {
      return (
        escapeHtml(secMatch[1])
        + wrapToken('hl-ty', secMatch[2])
        + (secMatch[3].trimStart().startsWith('#') ? wrapToken('hl-cm', secMatch[3]) : escapeHtml(secMatch[3]))
      );
    }
    const kvMatch = line.match(/^([ \t]*)("(?:\\.|[^"\\])*"|'[^']*'|[a-zA-Z0-9_.-]+)([ \t]*=[ \t]*)(.*)$/);
    if (kvMatch) {
      return (
        escapeHtml(kvMatch[1])
        + wrapToken('hl-key', kvMatch[2])
        + escapeHtml(kvMatch[3])
        + highlightConfigValue(kvMatch[4])
      );
    }
    return highlightConfigValue(line);
  }).join('\n');
}

function highlightHtml(code) {
  const out = [];
  let plainStart = 0;
  const len = code.length;
  let i = 0;

  const flushPlain = (end) => {
    if (end > plainStart) out.push(escapeHtml(code.slice(plainStart, end)));
  };

  while (i < len) {
    if (code.startsWith('<!--', i)) {
      flushPlain(i);
      const close = code.indexOf('-->', i + 4);
      const end = close >= 0 ? close + 3 : len;
      out.push(wrapToken('hl-cm', code.slice(i, end)));
      i = end;
      plainStart = i;
      continue;
    }

    if (code[i] === '<' && i + 1 < len && (code[i + 1] === '!' || code[i + 1] === '?' || code[i + 1] === '/' || /[a-zA-Z]/.test(code[i + 1]))) {
      flushPlain(i);
      // Doctype / processing instruction
      if (code[i + 1] === '!' || code[i + 1] === '?') {
        const gt = code.indexOf('>', i);
        const end = gt >= 0 ? gt + 1 : len;
        out.push(wrapToken('hl-kw', code.slice(i, end)));
        i = end;
        plainStart = i;
        continue;
      }

      // Opening or closing tag
      const isClose = code[i + 1] === '/';
      out.push(escapeHtml(isClose ? '</' : '<'));
      i += isClose ? 2 : 1;

      const nameMatch = code.slice(i).match(/^[a-zA-Z][a-zA-Z0-9:._-]*/);
      if (nameMatch) {
        out.push(wrapToken('hl-tag', nameMatch[0]));
        i += nameMatch[0].length;
      }

      // Attributes inside tag
      while (i < len) {
        if (code[i] === '>') {
          out.push(escapeHtml('>'));
          i += 1;
          break;
        }
        if (code[i] === '/' && code[i + 1] === '>') {
          out.push(escapeHtml('/>'));
          i += 2;
          break;
        }
        if (code[i] === '"' || code[i] === "'") {
          const end = readQuoted(code, i, code[i], false);
          out.push(wrapToken('hl-str', code.slice(i, end)));
          i = end;
          continue;
        }
        if (/[a-zA-Z_:@]/.test(code[i])) {
          const attrMatch = code.slice(i).match(/^[a-zA-Z_:@][a-zA-Z0-9_.:-]*/);
          if (attrMatch) {
            out.push(wrapToken('hl-attr', attrMatch[0]));
            i += attrMatch[0].length;
            continue;
          }
        }
        out.push(escapeHtml(code[i]));
        i += 1;
      }
      plainStart = i;
      continue;
    }

    i += 1;
  }

  flushPlain(len);
  return out.join('');
}

function highlightCss(code) {
  const out = [];
  let plainStart = 0;
  const len = code.length;
  let i = 0;

  const flushPlain = (end) => {
    if (end > plainStart) out.push(escapeHtml(code.slice(plainStart, end)));
  };

  while (i < len) {
    const ch = code[i];
    const next = code[i + 1] || '';

    if (ch === '/' && next === '*') {
      flushPlain(i);
      const close = code.indexOf('*/', i + 2);
      const end = close >= 0 ? close + 2 : len;
      out.push(wrapToken('hl-cm', code.slice(i, end)));
      i = end;
      plainStart = i;
      continue;
    }

    if (ch === '/' && next === '/') {
      flushPlain(i);
      const nl = code.indexOf('\n', i);
      const end = nl >= 0 ? nl : len;
      out.push(wrapToken('hl-cm', code.slice(i, end)));
      i = end;
      plainStart = i;
      continue;
    }

    if (ch === '"' || ch === "'") {
      flushPlain(i);
      const end = readQuoted(code, i, ch, true);
      out.push(wrapToken('hl-str', code.slice(i, end)));
      i = end;
      plainStart = i;
      continue;
    }

    if (ch === '@' && /[a-zA-Z-]/.test(next)) {
      const m = code.slice(i).match(/^@[a-zA-Z-]+/);
      if (m) {
        flushPlain(i);
        out.push(wrapToken('hl-kw', m[0]));
        i += m[0].length;
        plainStart = i;
        continue;
      }
    }

    if (ch === '!' && code.startsWith('!important', i)) {
      flushPlain(i);
      out.push(wrapToken('hl-kw', '!important'));
      i += 10;
      plainStart = i;
      continue;
    }

    if (ch === '-' && next === '-') {
      const m = code.slice(i).match(/^--[a-zA-Z0-9_-]+/);
      if (m) {
        flushPlain(i);
        out.push(wrapToken('hl-var', m[0]));
        i += m[0].length;
        plainStart = i;
        continue;
      }
    }

    if (ch === '#' && /[0-9a-fA-F]{3,8}\b/.test(code.slice(i + 1))) {
      const m = code.slice(i).match(/^#[0-9a-fA-F]{3,8}\b/);
      if (m) {
        flushPlain(i);
        out.push(wrapToken('hl-num', m[0]));
        i += m[0].length;
        plainStart = i;
        continue;
      }
    }

    if (isDigit(ch) && (i === 0 || !/[a-zA-Z0-9_-]/.test(code[i - 1]))) {
      const m = code.slice(i).match(/^\d+(?:\.\d+)?(?:px|rem|em|vh|vw|vmin|vmax|ch|ex|cm|mm|in|pt|pc|deg|rad|turn|s|ms|fr|%)?/);
      if (m) {
        flushPlain(i);
        out.push(wrapToken('hl-num', m[0]));
        i += m[0].length;
        plainStart = i;
        continue;
      }
    }

    if (/[a-zA-Z-]/.test(ch) && (i === 0 || !/[a-zA-Z0-9_-]/.test(code[i - 1]))) {
      const m = code.slice(i).match(/^[a-zA-Z-]+/);
      if (m) {
        const end = i + m[0].length;
        const after = nextNonSpaceChar(code, end);
        const prev = i > 0 ? code[i - 1] : '\n';
        if (after === '(') {
          flushPlain(i);
          out.push(wrapToken('hl-fn', m[0]));
          i = end;
          plainStart = i;
          continue;
        }
        if (after === ':' && (prev === '\n' || prev === ' ' || prev === '\t' || prev === '{' || prev === ';')) {
          flushPlain(i);
          out.push(wrapToken('hl-key', m[0]));
          i = end;
          plainStart = i;
          continue;
        }
        i = end;
        continue;
      }
    }

    i += 1;
  }

  flushPlain(len);
  return out.join('');
}

/**
 * Zero-dependency XSS-safe syntax highlighter.
 * Always escapes every raw slice before wrapping in safe token spans.
 * @param {unknown} inputCode
 * @param {string} lang
 * @returns {string}
 */
function highlightCode(inputCode, lang) {
  const code = String(inputCode ?? '');
  if (!code) return '';

  const norm = normalizeHighlightLang(lang);
  if (!norm || code.length > HIGHLIGHT_MAX_CHARS || countLinesFast(code) > HIGHLIGHT_MAX_LINES) {
    return escapeHtml(code);
  }

  switch (norm) {
    case 'diff':
      return code.split('\n').map((line) => {
        const diffCls = getDiffLineClass(line);
        return diffCls ? `<span class="${diffCls}">${escapeHtml(line)}</span>` : escapeHtml(line);
      }).join('\n');
    case 'sh':
      return highlightShell(code);
    case 'json':
      return highlightJson(code);
    case 'yaml':
      return highlightYaml(code);
    case 'toml':
      return highlightToml(code);
    case 'html':
      return highlightHtml(code);
    case 'css':
      return highlightCss(code);
    case 'js':
    case 'ts':
    case 'py':
    case 'sql':
    case 'go':
    case 'rs':
    case 'cstyle':
      return highlightCodeLike(code, norm);
    default:
      return escapeHtml(code);
  }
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

function formatFileLineRef(lineRef) {
  const raw = String(lineRef || '').trim();
  if (!raw) return '';
  const match = raw.match(/^L?(\d+)(?:\s*[-–:]\s*L?(\d+))?$/i);
  if (!match) return '';
  return match[2] ? `${match[1]}-${match[2]}` : match[1];
}

function getFileIconSpec(name, isDir) {
  const lower = String(name || '').toLowerCase();
  if (isDir) {
    return {
      cls: 'is-dir',
      svg: '<svg class="md-file-svg" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4.4A1.4 1.4 0 0 1 3.4 3h2.7l1.3 1.4h5.2A1.4 1.4 0 0 1 14 5.8v5.8A1.4 1.4 0 0 1 12.6 13H3.4A1.4 1.4 0 0 1 2 11.6z"/></svg>',
    };
  }
  if (/^(dockerfile|containerfile)(\..+)?$/.test(lower) || /\.dockerfile$/.test(lower)) {
    return { cls: 'is-docker', badge: 'DK' };
  }
  if (/^\.env(\..+)?$/.test(lower) || /\.env$/.test(lower)) {
    return { cls: 'is-env', badge: 'ENV' };
  }
  if (/\.lock$/.test(lower)) {
    return { cls: 'is-lock', badge: 'LK' };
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
  if (/\.(html?|xml|svg)$/.test(lower)) {
    return { cls: 'is-html', badge: '<>' };
  }
  if (/\.go$/.test(lower)) {
    return { cls: 'is-go', badge: 'GO' };
  }
  if (/\.rs$/.test(lower)) {
    return { cls: 'is-rs', badge: 'RS' };
  }
  if (/\.sql$/.test(lower)) {
    return { cls: 'is-sql', badge: 'SQL' };
  }
  if (/\.(png|jpe?g|webp|gif|ico)$/.test(lower)) {
    return { cls: 'is-img', badge: 'IMG' };
  }
  if (/\.log$/.test(lower)) {
    return { cls: 'is-log', badge: 'LOG' };
  }
  if (/\.(diff|patch)$/.test(lower)) {
    return { cls: 'is-diff', badge: '±' };
  }
  if (/\.(c|cpp|cc|h|hpp)$/.test(lower)) {
    return { cls: 'is-c', badge: 'C' };
  }
  if (/\.(java|kt)$/.test(lower)) {
    return { cls: 'is-java', badge: 'JV' };
  }
  if (/\.(csv|tsv)$/.test(lower)) {
    return { cls: 'is-csv', badge: 'CSV' };
  }
  if (/\.txt$/.test(lower)) {
    return { cls: 'is-txt', badge: 'TXT' };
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
  const cleanLine = formatFileLineRef(parsedTarget.lineRef);
  const lineHtml = cleanLine
    ? `<span class="md-file-line">:${escapeHtml(cleanLine)}</span>`
    : '';
  const parentHtml = displayParent
    ? `<span class="md-file-parent"> · ${escapeHtml(displayParent)}</span>`
    : '';

  return (
    `<button type="button" class="md-file-chip" data-open-file="${escapeHtml(copyTarget)}" data-copy-path="${escapeHtml(copyTarget)}" title="点击打开或预览源码: ${escapeHtml(copyTarget)}（右键/Shift+点击复制路径）">`
    + iconHtml
    + `<span class="md-file-name">${escapeHtml(displayName)}</span>`
    + lineHtml
    + parentHtml
    + `</button>`
  );
}

function renderCodeBlockHtml(lang, code) {
  const safeLang = String(lang || '').replace(/[^a-zA-Z0-9_+#.-]/g, '').slice(0, 32);
  const label = safeLang ? escapeHtml(safeLang) : 'code';
  const normLang = normalizeHighlightLang(safeLang);
  const isDiff = normLang === 'diff';

  const rawLines = code.split('\n');
  const lineCount = rawLines.length;
  const showLineNumbers = lineCount >= 3 && !isDiff;
  const isLong = lineCount > CODE_FOLD_THRESHOLD;

  let linesHtml;
  if (isDiff) {
    linesHtml = rawLines.map((line) => {
      const diffCls = getDiffLineClass(line);
      const clsAttr = diffCls ? `md-code-line ${diffCls}` : 'md-code-line';
      return `<span class="${clsAttr}">${escapeHtml(line)}</span>`;
    }).join('\n');
  } else {
    const highlighted = highlightCode(code, safeLang);
    const hlLines = highlighted.split('\n');
    linesHtml = rawLines.map((_raw, idx) => {
      const lineAttr = showLineNumbers ? ` data-line="${idx + 1}"` : '';
      return `<span class="md-code-line"${lineAttr}>${hlLines[idx] ?? ''}</span>`;
    }).join('\n');
  }

  const blockCls = [
    'md-code-block',
    isDiff ? 'is-diff' : '',
    isLong ? 'is-collapsible is-clamped' : '',
  ].filter(Boolean).join(' ');

  const linesMetaHtml = lineCount >= 2
    ? `<span class="md-code-lines">${lineCount} 行</span>`
    : '';

  const foldBtnHtml = isLong
    ? `<button type="button" class="md-code-action-btn" data-toggle-code-fold data-line-count="${lineCount}" title="展开或收起长代码块">展开 (${lineCount} 行)</button>`
    : '';

  const expandBarHtml = isLong
    ? `<div class="md-code-expand-bar"><button type="button" class="md-code-expand-btn" data-toggle-code-fold data-line-count="${lineCount}">展开全部 ${lineCount} 行</button></div>`
    : '';

  return (
    `<div class="${blockCls}">`
    + `<div class="md-code-header">`
    + `<div class="md-code-meta">`
    + `<span class="md-code-lang">${label}</span>`
    + linesMetaHtml
    + `</div>`
    + `<div class="md-code-actions">`
    + `<button type="button" class="md-code-action-btn" data-toggle-code-wrap title="切换自动折行">折行</button>`
    + foldBtnHtml
    + `<button type="button" class="md-copy-btn" data-copy-code title="复制代码">复制</button>`
    + `</div>`
    + `</div>`
    + `<pre><code>${linesHtml}</code></pre>`
    + expandBarHtml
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

function measureIndent(ws) {
  let width = 0;
  for (let i = 0; i < ws.length; i += 1) {
    width += ws[i] === '\t' ? 2 : 1;
  }
  return width;
}

function renderListNodes(nodes, inlineTokens) {
  if (!nodes.length) return '';
  const groups = [];
  for (const node of nodes) {
    const last = groups[groups.length - 1];
    if (last && last.type === node.type) {
      last.items.push(node);
    } else {
      groups.push({ type: node.type, items: [node] });
    }
  }
  return groups.map((group) => {
    const itemsHtml = group.items.map((node) => {
      const childrenHtml = renderListNodes(node.children, inlineTokens);
      if (node.type === 'ul') {
        const taskMatch = node.text.match(/^\[([ xX])\]\s+(.+)$/);
        if (taskMatch) {
          const checked = taskMatch[1].toLowerCase() === 'x';
          const checkedCls = checked ? ' is-checked' : '';
          return (
            `<li class="md-task-item${checkedCls}">`
            + `<span class="md-task-box${checkedCls}" aria-hidden="true">${checked ? '✓' : ''}</span>`
            + `<span class="md-task-text">${formatInline(taskMatch[2], inlineTokens)}</span>`
            + childrenHtml
            + `</li>`
          );
        }
      }
      return `<li>${formatInline(node.text, inlineTokens)}${childrenHtml}</li>`;
    }).join('');
    return `<${group.type}>${itemsHtml}</${group.type}>`;
  }).join('');
}

function buildListHtml(entries, inlineTokens) {
  if (!entries.length) return '';
  const roots = [];
  const stack = []; // { indent, depth, node }

  for (const entry of entries) {
    while (stack.length > 0 && entry.indent <= stack[stack.length - 1].indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    const node = { type: entry.type, text: entry.text, children: [] };

    if (!parent) {
      roots.push(node);
      stack.push({ indent: entry.indent, depth: 0, node });
    } else if (parent.depth >= MAX_LIST_DEPTH) {
      // Clamp nesting to 4 levels (depth 0..3): append as sibling inside the deepest parent container
      const grandParent = stack[stack.length - 2];
      if (grandParent) {
        grandParent.node.children.push(node);
      } else {
        roots.push(node);
      }
      stack[stack.length - 1] = { indent: entry.indent, depth: MAX_LIST_DEPTH, node };
    } else {
      parent.node.children.push(node);
      stack.push({ indent: entry.indent, depth: parent.depth + 1, node });
    }
  }

  return renderListNodes(roots, inlineTokens);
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
  let listEntries = [];
  let listBaseIndent = 0;
  let quoteLines = [];

  const flushParagraph = () => {
    if (!paragraphLines.length) return;
    const html = paragraphLines.map((line) => formatInline(line, inlineTokens)).join('<br>');
    out.push(`<p>${html}</p>`);
    paragraphLines = [];
  };

  const flushList = () => {
    if (!listEntries.length) return;
    out.push(buildListHtml(listEntries, inlineTokens));
    listEntries = [];
    listBaseIndent = 0;
  };

  const flushQuote = () => {
    if (!quoteLines.length) return;
    const calloutMatch = quoteLines[0].match(/^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
    if (calloutMatch) {
      const kind = calloutMatch[1].toLowerCase();
      const spec = CALLOUT_SPECS[kind];
      if (spec) {
        const bodyLines = [];
        if (calloutMatch[2]) bodyLines.push(calloutMatch[2]);
        for (let k = 1; k < quoteLines.length; k += 1) {
          bodyLines.push(quoteLines[k]);
        }
        const bodyHtml = bodyLines.map((line) => formatInline(line, inlineTokens)).join('<br>');
        out.push(
          `<div class="md-callout is-${kind}">`
          + `<div class="md-callout-title">${spec.icon}<span>${spec.title}</span></div>`
          + `<div class="md-callout-body">${bodyHtml}</div>`
          + `</div>`,
        );
        quoteLines = [];
        return;
      }
    }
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

    const ulMatch = line.match(/^([ \t]*)[-*+]\s+(.+)$/);
    if (ulMatch) {
      const indent = measureIndent(ulMatch[1]);
      if (listEntries.length > 0 || indent <= 3) {
        flushParagraph();
        flushQuote();
        if (!listEntries.length) {
          listBaseIndent = indent;
        } else if (indent <= listBaseIndent && listEntries[0].type !== 'ul') {
          flushList();
          listBaseIndent = indent;
        }
        listEntries.push({ indent, type: 'ul', text: ulMatch[2] });
        continue;
      }
    }

    const olMatch = line.match(/^([ \t]*)\d+\.\s+(.+)$/);
    if (olMatch) {
      const indent = measureIndent(olMatch[1]);
      if (listEntries.length > 0 || indent <= 3) {
        flushParagraph();
        flushQuote();
        if (!listEntries.length) {
          listBaseIndent = indent;
        } else if (indent <= listBaseIndent && listEntries[0].type !== 'ol') {
          flushList();
          listBaseIndent = indent;
        }
        listEntries.push({ indent, type: 'ol', text: olMatch[2] });
        continue;
      }
    }

    flushList();
    flushQuote();
    paragraphLines.push(line);
  }

  flushAll();

  return out.join('\n').replace(CODE_BLOCK_TOKEN_RE, (_m, idx) => codeBlocks[Number(idx)] ?? '');
}

function highlightCodeLines(code, lang) {
  const highlighted = highlightCode(code, lang);
  return String(highlighted ?? '').split('\n');
}

global.CodexDeck = Object.assign(global.CodexDeck || {}, {
  escapeHtml,
  sanitizeHttpUrl,
  highlightCode,
  highlightCodeLines,
  renderMarkdown,
});
})(typeof window !== 'undefined' ? window : globalThis);
