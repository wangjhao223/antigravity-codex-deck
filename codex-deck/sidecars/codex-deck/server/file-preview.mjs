import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const MAX_PREVIEW_BYTES = 512 * 1024;
export const MAX_PREVIEW_LINES = 4000;
const BINARY_SNIFF_BYTES = 8192;

const ALLOWED_ENV_TEMPLATES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
]);

const BLOCKED_BASENAMES = new Set([
  'api_keys.env',
  'auth.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
]);

const BLOCKED_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
]);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.exe',
  '.dll',
  '.so',
  '.wasm',
  '.mp4',
  '.mp3',
  '.sqlite',
  '.db',
]);

const LANGUAGE_BY_EXT = {
  '.js': 'js',
  '.jsx': 'jsx',
  '.ts': 'ts',
  '.tsx': 'tsx',
  '.mts': 'ts',
  '.cts': 'ts',
  '.mjs': 'mjs',
  '.cjs': 'cjs',
  '.json': 'json',
  '.jsonc': 'json',
  '.css': 'css',
  '.scss': 'css',
  '.less': 'css',
  '.html': 'html',
  '.htm': 'html',
  '.md': 'md',
  '.markdown': 'md',
  '.py': 'py',
  '.sh': 'sh',
  '.zsh': 'sh',
  '.bash': 'bash',
  '.yml': 'yml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.sql': 'sql',
  '.rs': 'rs',
  '.go': 'go',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.java': 'java',
  '.xml': 'xml',
  '.svg': 'xml',
  '.ini': 'ini',
  '.cfg': 'ini',
  '.conf': 'ini',
  '.diff': 'diff',
  '.patch': 'diff',
  '.txt': 'text',
};

function createPreviewError(statusCode, message, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function toPositiveInt(raw) {
  const num = Number.parseInt(raw, 10);
  return Number.isInteger(num) && num >= 1 ? num : null;
}

function realpathIfExists(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function normalizePathForCompare(p) {
  const resolved = resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideDir(filePath, dirPath) {
  if (!dirPath) return false;
  const f = normalizePathForCompare(filePath);
  const d = normalizePathForCompare(dirPath);
  const dWithSep = d.endsWith(sep) ? d : d + sep;
  return f === d || f.startsWith(dWithSep);
}

/**
 * Parse a file path reference that may include a line/range/column suffix.
 * Supports: path:12, path:12-45, path:12:4, path#L12, path#L12-L45.
 * Preserves Windows drive letters (e.g. C:\dir\file.ts).
 */
export function parseFileTarget(rawPath) {
  const str = String(rawPath ?? '').trim();
  if (!str) {
    return { filePath: '', line: null, endLine: null };
  }

  const driveMatch = /^([A-Za-z]:)(?=[\\/]|$)/.exec(str);
  const prefix = driveMatch ? driveMatch[1] : '';
  const rest = driveMatch ? str.slice(2) : str;

  const hashMatch = /^(.*?)#L(\d+)(?:-L?(\d+))?$/i.exec(rest);
  if (hashMatch) {
    const filePart = prefix + hashMatch[1];
    const line = toPositiveInt(hashMatch[2]);
    const rawEnd = hashMatch[3] ? toPositiveInt(hashMatch[3]) : null;
    if (filePart && line !== null) {
      if (rawEnd !== null && rawEnd < line) {
        return { filePath: filePart, line: rawEnd, endLine: line };
      }
      return { filePath: filePart, line, endLine: rawEnd };
    }
  }

  const rangeMatch = /^(.*):(\d+)-(\d+)$/.exec(rest);
  if (rangeMatch) {
    const filePart = prefix + rangeMatch[1];
    const line = toPositiveInt(rangeMatch[2]);
    const rawEnd = toPositiveInt(rangeMatch[3]);
    if (filePart && line !== null && rawEnd !== null) {
      if (rawEnd < line) {
        return { filePath: filePart, line: rawEnd, endLine: line };
      }
      return { filePath: filePart, line, endLine: rawEnd };
    }
  }

  const lineColMatch = /^(.*):(\d+):(\d+)$/.exec(rest);
  if (lineColMatch) {
    const filePart = prefix + lineColMatch[1];
    const line = toPositiveInt(lineColMatch[2]);
    if (filePart && line !== null) {
      return { filePath: filePart, line, endLine: null };
    }
  }

  const lineMatch = /^(.*):(\d+)$/.exec(rest);
  if (lineMatch) {
    const filePart = prefix + lineMatch[1];
    const line = toPositiveInt(lineMatch[2]);
    if (filePart && line !== null) {
      return { filePath: filePart, line, endLine: null };
    }
  }

  return { filePath: str, line: null, endLine: null };
}

function stripFileUrlPrefix(raw) {
  let cleaned = String(raw ?? '').trim();
  if (!/^file:\/\//i.test(cleaned)) {
    return cleaned;
  }
  const withoutScheme = cleaned.replace(/^file:\/\/(?:localhost)?/i, '');
  const hashIdx = withoutScheme.indexOf('#');
  const pathPart = hashIdx >= 0 ? withoutScheme.slice(0, hashIdx) : withoutScheme;
  const hashPart = hashIdx >= 0 ? withoutScheme.slice(hashIdx) : '';
  let decodedPath = pathPart;
  try {
    decodedPath = decodeURIComponent(pathPart);
  } catch {
    // Keep raw path if URI decoding fails.
  }
  if (/^\/[A-Za-z]:[\\/]/.test(decodedPath)) {
    decodedPath = decodedPath.slice(1);
  }
  return decodedPath + hashPart;
}

function isSensitiveFilePath(realPath) {
  const baseLower = basename(realPath).toLowerCase();
  const extLower = extname(baseLower);

  if (baseLower === '.env') return true;
  if (baseLower.startsWith('.env.') && !ALLOWED_ENV_TEMPLATES.has(baseLower)) {
    return true;
  }
  if (BLOCKED_BASENAMES.has(baseLower)) return true;
  if (BLOCKED_EXTENSIONS.has(extLower)) return true;

  const home = homedir();
  const sensitiveDirs = [
    join(home, '.ssh'),
    join(home, '.aws'),
    realpathIfExists(join(home, '.ssh')),
    realpathIfExists(join(home, '.aws')),
  ];
  for (const dir of sensitiveDirs) {
    if (isInsideDir(realPath, dir)) {
      return true;
    }
  }

  return false;
}

function detectLanguage(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (LANGUAGE_BY_EXT[ext]) return LANGUAGE_BY_EXT[ext];
  const base = basename(filePath).toLowerCase();
  if (base === 'dockerfile') return 'dockerfile';
  if (base === 'makefile') return 'makefile';
  return 'text';
}

function trimIncompleteUtf8Tail(buf) {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  let continuationCount = 0;
  while (i >= 0 && continuationCount < 3 && (buf[i] & 0xc0) === 0x80) {
    continuationCount += 1;
    i -= 1;
  }
  if (i < 0) return buf;
  const lead = buf[i];
  let expectedLen = 1;
  if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  else return buf;

  const actualLen = buf.length - i;
  if (actualLen < expectedLen) {
    return buf.subarray(0, i);
  }
  return buf;
}

/**
 * Safely read a read-only UTF-8 text preview of a local file.
 */
export function readFilePreview({ path: rawPath, cwd = '', projectRoot = '' } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw createPreviewError(400, 'path is required', 'INVALID_PATH');
  }
  const stripped = stripFileUrlPrefix(rawPath);
  const target = parseFileTarget(stripped);
  let candidate = target.filePath;
  if (!candidate || candidate.includes('\0')) {
    throw createPreviewError(400, 'Invalid file path', 'INVALID_PATH');
  }

  if (candidate === '~' || candidate.startsWith('~/') || candidate.startsWith('~\\')) {
    candidate = join(homedir(), candidate.slice(1));
  }

  let resolvedPath = '';
  if (isAbsolute(candidate)) {
    resolvedPath = resolve(candidate);
  } else {
    const cwdCandidate = cwd ? resolve(cwd, candidate) : '';
    const rootCandidate = projectRoot ? resolve(projectRoot, candidate) : '';
    if (cwdCandidate && existsSync(cwdCandidate)) {
      resolvedPath = cwdCandidate;
    } else if (rootCandidate && existsSync(rootCandidate)) {
      resolvedPath = rootCandidate;
    } else {
      resolvedPath = cwdCandidate || rootCandidate || resolve(candidate);
    }
  }

  let realPath;
  try {
    realPath = realpathSync(resolvedPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw createPreviewError(404, 'File not found', 'FILE_NOT_FOUND');
    }
    if (err?.code === 'EACCES' || err?.code === 'EPERM') {
      throw createPreviewError(403, 'Permission denied', 'PERMISSION_DENIED');
    }
    throw createPreviewError(400, err?.message || 'Unable to resolve file path', 'INVALID_PATH');
  }

  let st;
  try {
    st = statSync(realPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw createPreviewError(404, 'File not found', 'FILE_NOT_FOUND');
    }
    throw createPreviewError(403, 'Cannot access file', 'PERMISSION_DENIED');
  }

  if (!st.isFile()) {
    throw createPreviewError(400, 'Target path is not a regular file', 'NOT_A_FILE');
  }

  if (isSensitiveFilePath(realPath)) {
    throw createPreviewError(403, 'Access to sensitive credential or key files is blocked', 'SENSITIVE_FILE_BLOCKED');
  }

  const extLower = extname(realPath).toLowerCase();
  if (BINARY_EXTENSIONS.has(extLower)) {
    throw createPreviewError(415, 'Binary files are not supported for preview', 'BINARY_FILE_UNSUPPORTED');
  }

  const byteSize = st.size;
  const bytesToRead = Math.min(byteSize, MAX_PREVIEW_BYTES);
  const rawBuffer = Buffer.allocUnsafe(bytesToRead);
  let bytesRead = 0;

  let fd;
  try {
    fd = openSync(realPath, 'r');
    while (bytesRead < bytesToRead) {
      const chunk = readSync(fd, rawBuffer, bytesRead, bytesToRead - bytesRead, bytesRead);
      if (chunk <= 0) break;
      bytesRead += chunk;
    }
  } catch (err) {
    if (err?.code === 'EACCES' || err?.code === 'EPERM') {
      throw createPreviewError(403, 'Permission denied', 'PERMISSION_DENIED');
    }
    throw createPreviewError(500, err?.message || 'Failed to read file', 'FILE_READ_FAILED');
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }

  const dataBuf = bytesRead === rawBuffer.length ? rawBuffer : rawBuffer.subarray(0, bytesRead);
  const sniffLen = Math.min(dataBuf.length, BINARY_SNIFF_BYTES);
  if (dataBuf.subarray(0, sniffLen).includes(0x00)) {
    throw createPreviewError(415, 'Binary files are not supported for preview', 'BINARY_FILE_UNSUPPORTED');
  }

  const byteTruncated = byteSize > MAX_PREVIEW_BYTES;
  const decodeBuf = byteTruncated ? trimIncompleteUtf8Tail(dataBuf) : dataBuf;
  const fullText = decodeBuf.toString('utf8');

  let truncated = byteTruncated;
  let content = fullText;
  let totalLines = 0;

  if (fullText.length > 0) {
    const lines = fullText.split(/\r?\n/);
    totalLines = lines.length;
    if (lines.length > MAX_PREVIEW_LINES) {
      content = lines.slice(0, MAX_PREVIEW_LINES).join('\n');
      truncated = true;
    }
  }

  const baseDir = cwd || projectRoot;
  let relativePath = '';
  if (baseDir) {
    const realBase = realpathIfExists(baseDir);
    if (isInsideDir(realPath, realBase)) {
      relativePath = relative(realBase, realPath).split(sep).join('/');
    }
  }

  return {
    ok: true,
    path: realPath,
    relativePath,
    name: basename(realPath),
    language: detectLanguage(realPath),
    line: target.line,
    endLine: target.endLine,
    content,
    totalLines,
    truncated,
    byteSize,
  };
}
