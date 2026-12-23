import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const IGNORED_SEARCH_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '__pycache__', '.venv', 'target']);
const MAX_UPLOAD_BYTES = 24 * 1024 * 1024;

export function isImageFilePath(filePath) {
  return IMAGE_EXTENSIONS.has(extname(String(filePath || '')).toLowerCase());
}

const execFileAsync = promisify(execFile);

function createFsError(statusCode, message, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function isWslLinux() {
  if (process.platform !== 'linux') return false;
  try {
    const version = readFileSync('/proc/version', 'utf8');
    return /microsoft/i.test(version);
  } catch {
    return false;
  }
}

function findExecutableOnPath(names, extraDirs = []) {
  const pathEntries = (process.env.PATH || '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean);
  const dirs = [...pathEntries, ...extraDirs];
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function hasGitMarker(dirPath) {
  try {
    return existsSync(join(dirPath, '.git'));
  } catch {
    return false;
  }
}

function buildShortcuts(homeDir) {
  const shortcuts = [];
  const seen = new Set();
  const pushShortcut = (label, targetPath) => {
    if (!targetPath || seen.has(targetPath)) return;
    try {
      if (statSync(targetPath).isDirectory()) {
        seen.add(targetPath);
        shortcuts.push({ label, path: targetPath });
      }
    } catch {
      // Ignore inaccessible shortcut paths.
    }
  };

  pushShortcut('主目录 (~)', homeDir);
  pushShortcut('Gemini 工作区', join(homeDir, 'Gemini workspace'));
  pushShortcut('Projects', join(homeDir, 'projects'));
  pushShortcut('Workspace', join(homeDir, 'workspace'));

  if (isWslLinux()) {
    pushShortcut('Windows C:', '/mnt/c');
    pushShortcut('Windows D:', '/mnt/d');
  }
  if (process.platform !== 'win32') {
    pushShortcut('根目录 /', '/');
  }

  return shortcuts;
}

/**
 * Browse subdirectories at `dirPath` for the built-in folder picker UI.
 * @param {{ dirPath?: string, showHidden?: boolean }} [options]
 */
export function browseDirectory({ dirPath = '', showHidden = false } = {}) {
  const home = homedir();
  const raw = typeof dirPath === 'string' ? dirPath.trim() : '';
  const target = raw
    ? (raw === '~' ? home : raw.startsWith('~/') ? join(home, raw.slice(2)) : raw)
    : home;

  if (!isAbsolute(target)) {
    throw createFsError(400, '目录路径必须是绝对路径', 'INVALID_PATH');
  }

  const resolved = resolve(target);
  let stats;
  try {
    stats = statSync(resolved);
  } catch {
    throw createFsError(404, `目录不存在: ${resolved}`, 'DIR_NOT_FOUND');
  }
  if (!stats.isDirectory()) {
    throw createFsError(400, `目标不是目录: ${resolved}`, 'NOT_A_DIRECTORY');
  }

  let entries;
  try {
    entries = readdirSync(resolved, { withFileTypes: true });
  } catch (err) {
    throw createFsError(403, `无法读取目录: ${err?.message || resolved}`, 'DIR_UNREADABLE');
  }

  const directories = [];
  for (const entry of entries) {
    const name = entry.name;
    if (!showHidden && name.startsWith('.')) {
      continue;
    }
    const fullPath = join(resolved, name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = statSync(fullPath).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    directories.push({
      name,
      path: fullPath,
      isGitRepo: hasGitMarker(fullPath),
    });
  }

  directories.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  const parent = dirname(resolved);
  const parentPath = parent !== resolved ? parent : null;

  return {
    currentPath: resolved,
    currentName: basename(resolved) || resolved,
    parentPath,
    isGitRepo: hasGitMarker(resolved),
    shortcuts: buildShortcuts(home),
    directories,
  };
}

function buildPowerShellFolderScript(winInitialDir) {
  const escapedInit = String(winInitialDir || '').replace(/'/g, "''");
  const lines = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.TopMost = $true',
    '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
    '$owner.WindowState = [System.Windows.Forms.FormWindowState]::Minimized',
    '$owner.ShowInTaskbar = $false',
    '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
    "$dlg.Description = '选择 Codex Deck 项目文件夹'",
    '$dlg.UseDescriptionForTitle = $true',
    '$dlg.ShowNewFolderButton = $true',
    '$dlg.AutoUpgradeEnabled = $true',
  ];
  if (escapedInit) {
    lines.push(`if (Test-Path -LiteralPath '${escapedInit}') { $dlg.SelectedPath = '${escapedInit}' }`);
  }
  lines.push(
    '$result = $dlg.ShowDialog($owner)',
    '$owner.Dispose()',
    'if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) { Write-Output $dlg.SelectedPath }'
  );
  return lines.join('; ');
}

/**
 * Open the host OS native folder picker dialog (supports WSL2->Windows Explorer,
 * native Windows, macOS Finder, and Linux zenity/kdialog).
 * @param {{ initialPath?: string }} [options]
 */
export async function pickNativeDirectory({ initialPath = '' } = {}) {
  const startPath = typeof initialPath === 'string' && initialPath.trim() && existsSync(initialPath.trim())
    ? resolve(initialPath.trim())
    : homedir();

  // WSL2: launch Windows native Explorer FolderBrowserDialog and translate path with wslpath.
  if (isWslLinux()) {
    const psExe = findExecutableOnPath(
      ['powershell.exe'],
      ['/mnt/c/Windows/System32/WindowsPowerShell/v1.0']
    );
    const wslpathBin = findExecutableOnPath(['wslpath'], ['/usr/bin', '/bin']);
    if (!psExe || !wslpathBin) {
      return {
        supported: false,
        cancelled: false,
        path: null,
        error: '当前 WSL 环境未检测到 powershell.exe 或 wslpath，请使用下方内嵌目录浏览器选择。',
      };
    }

    let winInit = '';
    try {
      const { stdout } = await execFileAsync(wslpathBin, ['-w', startPath], {
        windowsHide: true,
        timeout: 5000,
      });
      winInit = stdout.trim();
    } catch {
      winInit = '';
    }

    const script = buildPowerShellFolderScript(winInit);
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    try {
      const { stdout } = await execFileAsync(
        psExe,
        ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded],
        { windowsHide: true, timeout: 180_000, maxBuffer: 1024 * 1024 }
      );
      const selectedWin = stdout.trim().split(/\r?\n/).pop()?.trim() || '';
      if (!selectedWin) {
        return { supported: true, cancelled: true, path: null };
      }
      const { stdout: linuxOut } = await execFileAsync(wslpathBin, ['-u', selectedWin], {
        windowsHide: true,
        timeout: 5000,
      });
      const linuxPath = linuxOut.trim();
      if (!linuxPath || !existsSync(linuxPath)) {
        return {
          supported: true,
          cancelled: false,
          path: null,
          error: `无法访问转换后的路径: ${linuxPath || selectedWin}`,
        };
      }
      return { supported: true, cancelled: false, path: resolve(linuxPath) };
    } catch (err) {
      return {
        supported: true,
        cancelled: false,
        path: null,
        error: err?.message || '调起系统文件夹选择器失败，请使用内嵌目录浏览器。',
      };
    }
  }

  // Native Windows
  if (process.platform === 'win32') {
    const script = buildPowerShellFolderScript(startPath);
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded],
        { windowsHide: true, timeout: 180_000, maxBuffer: 1024 * 1024 }
      );
      const selected = stdout.trim().split(/\r?\n/).pop()?.trim() || '';
      if (!selected) {
        return { supported: true, cancelled: true, path: null };
      }
      return { supported: true, cancelled: false, path: resolve(selected) };
    } catch (err) {
      return {
        supported: true,
        cancelled: false,
        path: null,
        error: err?.message || '调起系统文件夹选择器失败',
      };
    }
  }

  // macOS
  if (process.platform === 'darwin') {
    try {
      const escaped = startPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const { stdout } = await execFileAsync(
        'osascript',
        ['-e', `POSIX path of (choose folder with prompt "选择 Codex Deck 项目文件夹" default location POSIX file "${escaped}")`],
        { timeout: 180_000 }
      );
      const selected = stdout.trim().replace(/\/+$/, '') || '/';
      return { supported: true, cancelled: false, path: selected };
    } catch (err) {
      if (/User canceled|-128/i.test(String(err?.stderr || err?.message || ''))) {
        return { supported: true, cancelled: true, path: null };
      }
      return { supported: true, cancelled: false, path: null, error: err?.message || '调起 Finder 失败' };
    }
  }

  // Native Linux desktop (zenity / kdialog)
  const zenityBin = findExecutableOnPath(['zenity'], ['/usr/bin', '/usr/local/bin']);
  if (zenityBin) {
    try {
      const { stdout } = await execFileAsync(
        zenityBin,
        ['--file-selection', '--directory', '--title=选择 Codex Deck 项目文件夹', `--filename=${startPath}/`],
        { timeout: 180_000 }
      );
      const selected = stdout.trim();
      if (!selected) return { supported: true, cancelled: true, path: null };
      return { supported: true, cancelled: false, path: resolve(selected) };
    } catch (err) {
      if (err?.code === 1) return { supported: true, cancelled: true, path: null };
      return { supported: true, cancelled: false, path: null, error: err?.message || '调起 zenity 失败' };
    }
  }

  const kdialogBin = findExecutableOnPath(['kdialog'], ['/usr/bin', '/usr/local/bin']);
  if (kdialogBin) {
    try {
      const { stdout } = await execFileAsync(
        kdialogBin,
        ['--getexistingdirectory', startPath, '--title', '选择 Codex Deck 项目文件夹'],
        { timeout: 180_000 }
      );
      const selected = stdout.trim();
      if (!selected) return { supported: true, cancelled: true, path: null };
      return { supported: true, cancelled: false, path: resolve(selected) };
    } catch (err) {
      if (err?.code === 1) return { supported: true, cancelled: true, path: null };
      return { supported: true, cancelled: false, path: null, error: err?.message || '调起 kdialog 失败' };
    }
  }

  return {
    supported: false,
    cancelled: false,
    path: null,
    error: '当前环境无系统桌面文件选择器，请直接使用下方内嵌目录浏览器。',
  };
}

function buildPowerShellOpenFilesScript(winInitialDir) {
  const escapedInit = String(winInitialDir || '').replace(/'/g, "''");
  const lines = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.TopMost = $true',
    '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
    '$owner.WindowState = [System.Windows.Forms.FormWindowState]::Minimized',
    '$owner.ShowInTaskbar = $false',
    '$dlg = New-Object System.Windows.Forms.OpenFileDialog',
    "$dlg.Title = '选择要导入到对话的文件或图片'",
    '$dlg.Multiselect = $true',
    "$dlg.Filter = '所有文件 (*.*)|*.*|图片文件 (*.png;*.jpg;*.jpeg;*.webp;*.gif)|*.png;*.jpg;*.jpeg;*.webp;*.gif'",
  ];
  if (escapedInit) {
    lines.push(`if (Test-Path -LiteralPath '${escapedInit}') { $dlg.InitialDirectory = '${escapedInit}' }`);
  }
  lines.push(
    '$result = $dlg.ShowDialog($owner)',
    '$owner.Dispose()',
    'if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.FileNames.Count -gt 0) { $dlg.FileNames | ForEach-Object { Write-Output $_ } }'
  );
  return lines.join('; ');
}

function buildFileMeta(filePath) {
  const abs = resolve(filePath);
  let size = 0;
  try {
    size = statSync(abs).size;
  } catch {
    size = 0;
  }
  return {
    path: abs,
    name: basename(abs),
    isImage: isImageFilePath(abs),
    size,
  };
}

/**
 * Open host OS native multi-file picker dialog for attaching local files/images to chat.
 */
export async function pickNativeFiles({ initialPath = '' } = {}) {
  const startPath = typeof initialPath === 'string' && initialPath.trim() && existsSync(initialPath.trim())
    ? resolve(initialPath.trim())
    : homedir();

  if (isWslLinux()) {
    const psExe = findExecutableOnPath(
      ['powershell.exe'],
      ['/mnt/c/Windows/System32/WindowsPowerShell/v1.0']
    );
    const wslpathBin = findExecutableOnPath(['wslpath'], ['/usr/bin', '/bin']);
    if (!psExe || !wslpathBin) {
      return { supported: false, cancelled: false, files: [], error: '未检测到 powershell.exe / wslpath' };
    }

    let winInit = '';
    try {
      const { stdout } = await execFileAsync(wslpathBin, ['-w', startPath], { windowsHide: true, timeout: 5000 });
      winInit = stdout.trim();
    } catch {
      winInit = '';
    }

    const script = buildPowerShellOpenFilesScript(winInit);
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    try {
      const { stdout } = await execFileAsync(
        psExe,
        ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded],
        { windowsHide: true, timeout: 180_000, maxBuffer: 2 * 1024 * 1024 }
      );
      const winPaths = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (winPaths.length === 0) {
        return { supported: true, cancelled: true, files: [] };
      }
      const files = [];
      for (const wp of winPaths) {
        try {
          const { stdout: linuxOut } = await execFileAsync(wslpathBin, ['-u', wp], { windowsHide: true, timeout: 5000 });
          const lp = linuxOut.trim();
          if (lp && existsSync(lp)) {
            files.push(buildFileMeta(lp));
          }
        } catch {
          // skip unreadable path
        }
      }
      return { supported: true, cancelled: false, files };
    } catch (err) {
      return { supported: true, cancelled: false, files: [], error: err?.message || '打开系统文件选择器失败' };
    }
  }

  if (process.platform === 'win32') {
    const script = buildPowerShellOpenFilesScript(startPath);
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded],
        { windowsHide: true, timeout: 180_000, maxBuffer: 2 * 1024 * 1024 }
      );
      const picked = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (picked.length === 0) return { supported: true, cancelled: true, files: [] };
      return { supported: true, cancelled: false, files: picked.filter((p) => existsSync(p)).map(buildFileMeta) };
    } catch (err) {
      return { supported: true, cancelled: false, files: [], error: err?.message || '打开系统文件选择器失败' };
    }
  }

  if (process.platform === 'darwin') {
    try {
      const escaped = startPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const { stdout } = await execFileAsync(
        'osascript',
        ['-e', `set chosen to choose file with prompt "选择要导入到对话的文件" default location POSIX file "${escaped}" with multiple selections allowed\nset out to ""\nrepeat with f in chosen\nset out to out & POSIX path of f & linefeed\nend repeat\nreturn out`],
        { timeout: 180_000 }
      );
      const picked = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (picked.length === 0) return { supported: true, cancelled: true, files: [] };
      return { supported: true, cancelled: false, files: picked.filter((p) => existsSync(p)).map(buildFileMeta) };
    } catch (err) {
      if (/User canceled|-128/i.test(String(err?.stderr || err?.message || ''))) {
        return { supported: true, cancelled: true, files: [] };
      }
      return { supported: true, cancelled: false, files: [], error: err?.message || '打开 Finder 失败' };
    }
  }

  const zenityBin = findExecutableOnPath(['zenity'], ['/usr/bin', '/usr/local/bin']);
  if (zenityBin) {
    try {
      const { stdout } = await execFileAsync(
        zenityBin,
        ['--file-selection', '--multiple', '--separator=\n', '--title=选择要导入到对话的文件', `--filename=${startPath}/`],
        { timeout: 180_000 }
      );
      const picked = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (picked.length === 0) return { supported: true, cancelled: true, files: [] };
      return { supported: true, cancelled: false, files: picked.filter((p) => existsSync(p)).map(buildFileMeta) };
    } catch (err) {
      if (err?.code === 1) return { supported: true, cancelled: true, files: [] };
      return { supported: true, cancelled: false, files: [], error: err?.message || '打开 zenity 失败' };
    }
  }

  return { supported: false, cancelled: false, files: [], error: '当前环境无系统文件选择器，已回退浏览器文件上传' };
}

/**
 * Save a pasted/dragged/uploaded file into <dataDir>/uploads and return its local metadata.
 */
export function saveUploadedFile({ dataDir, name = 'attachment', base64 = '', mimeType = '' } = {}) {
  if (!dataDir) {
    throw createFsError(500, 'Missing dataDir for upload', 'UPLOAD_ERROR');
  }
  if (typeof base64 !== 'string' || !base64.trim()) {
    throw createFsError(400, 'base64 file content is required', 'EMPTY_UPLOAD');
  }
  const stripped = base64.includes(',') && base64.startsWith('data:')
    ? base64.slice(base64.indexOf(',') + 1)
    : base64;
  const buf = Buffer.from(stripped.trim(), 'base64');
  if (buf.length === 0) {
    throw createFsError(400, 'Uploaded file is empty', 'EMPTY_UPLOAD');
  }
  if (buf.length > MAX_UPLOAD_BYTES) {
    throw createFsError(413, '文件超过 24 MB 大小限制', 'FILE_TOO_LARGE');
  }

  const rawName = basename(String(name || 'attachment')).replace(/[^\w.\u4e00-\u9fa5 -]+/g, '_').trim() || 'attachment';
  const extFromName = extname(rawName);
  let safeName = rawName.slice(0, 120);
  if (!extFromName && typeof mimeType === 'string') {
    if (mimeType.includes('png')) safeName += '.png';
    else if (mimeType.includes('jpeg') || mimeType.includes('jpg')) safeName += '.jpg';
    else if (mimeType.includes('webp')) safeName += '.webp';
    else if (mimeType.includes('gif')) safeName += '.gif';
    else if (mimeType.includes('plain')) safeName += '.txt';
  }

  const uploadsDir = join(resolve(dataDir), 'uploads');
  mkdirSync(uploadsDir, { recursive: true });
  const storedFile = join(uploadsDir, `${randomUUID().slice(0, 8)}-${safeName}`);
  writeFileSync(storedFile, buf);

  return {
    path: storedFile,
    name: safeName,
    isImage: isImageFilePath(storedFile) || String(mimeType || '').startsWith('image/'),
    size: buf.length,
    mimeType: String(mimeType || ''),
  };
}

/**
 * Strictly validate an external HTTP/HTTPS URL and return its canonical href.
 * Rejects non-http(s) schemes (javascript:, file:, data:, etc.) and control characters.
 * @param {string} rawUrl
 * @returns {string | null}
 */
export function validateExternalHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (/[\u0000-\u001f\u007f]/.test(parsed.href)) return null;
  return parsed.href;
}

function encodePowerShellOpenUrlCommand(safeUrl) {
  const escaped = String(safeUrl).replace(/'/g, "''");
  const script = `Start-Process -FilePath '${escaped}'`;
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * Open a validated http:// or https:// URL in the user's OS browser without shell interpolation.
 * Uses UTF-16LE base64 -EncodedCommand on WSL2/Windows so query chars (&, $, ;, %, ') stay literal.
 * @param {string} rawUrl
 * @param {{ spawnImpl?: typeof spawn, platform?: string, isWsl?: boolean, findExecutableImpl?: typeof findExecutableOnPath }} [options]
 */
export async function openExternalUrl(
  rawUrl,
  {
    spawnImpl = spawn,
    platform = process.platform,
    isWsl,
    findExecutableImpl = findExecutableOnPath,
  } = {}
) {
  const safeUrl = validateExternalHttpUrl(rawUrl);
  if (!safeUrl) {
    throw createFsError(400, '仅支持打开 http:// 或 https:// 链接', 'INVALID_URL');
  }

  const useWsl = typeof isWsl === 'boolean' ? isWsl : (platform === 'linux' && isWslLinux());
  let command;
  let args;
  let spawnOpts = { detached: true, stdio: 'ignore' };

  if (useWsl) {
    command = findExecutableImpl(
      ['powershell.exe'],
      ['/mnt/c/Windows/System32/WindowsPowerShell/v1.0']
    ) || 'powershell.exe';
    args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellOpenUrlCommand(safeUrl)];
    spawnOpts = { detached: true, stdio: 'ignore', windowsHide: true };
  } else if (platform === 'win32') {
    command = 'powershell.exe';
    args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellOpenUrlCommand(safeUrl)];
    spawnOpts = { detached: true, stdio: 'ignore', windowsHide: true };
  } else if (platform === 'darwin') {
    command = 'open';
    args = [safeUrl];
  } else {
    command = 'xdg-open';
    args = [safeUrl];
  }

  await new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let timer = null;
    let child = null;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      child?.removeListener?.('spawn', onSpawn);
      if (err) {
        rejectPromise(err);
      } else {
        resolvePromise();
      }
    };

    const onError = (err) => {
      if (settled) return;
      finish(createFsError(500, `无法唤起系统浏览器 (${command}): ${err?.message || err}`, 'OPEN_URL_FAILED'));
    };

    const onSpawn = () => {
      finish(null);
    };

    try {
      child = spawnImpl(command, args, spawnOpts);
    } catch (err) {
      onError(err);
      return;
    }

    if (!child) {
      finish(createFsError(500, `无法唤起系统浏览器 (${command})`, 'OPEN_URL_FAILED'));
      return;
    }

    // Keep persistent error listener so late async errors can never crash the sidecar.
    child.on?.('error', onError);
    child.once?.('spawn', onSpawn);
    timer = setTimeout(() => finish(null), 150);
    timer.unref?.();
    child.unref?.();
  });

  return { ok: true, url: safeUrl };
}

/**
 * Lightweight recursive workspace file search fallback when Codex fuzzyFileSearch is unavailable.
 */
export function searchWorkspaceFilesFallback({ root, query = '', limit = 20 } = {}) {
  if (!root || !existsSync(root)) return [];
  const rootAbs = resolve(root);
  const needle = String(query || '').trim().toLowerCase();
  const matches = [];
  const queue = [{ dir: rootAbs, depth: 0 }];
  let scanned = 0;

  while (queue.length > 0 && matches.length < limit && scanned < 2500) {
    const { dir, depth } = queue.shift();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      scanned += 1;
      const full = join(dir, entry.name);
      const rel = relative(rootAbs, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        if (IGNORED_SEARCH_DIRS.has(entry.name) || depth >= 5) continue;
        queue.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!needle || rel.toLowerCase().includes(needle) || entry.name.toLowerCase().includes(needle)) {
        matches.push({
          root: rootAbs,
          path: full,
          relPath: rel,
          name: entry.name,
          isImage: isImageFilePath(full),
        });
        if (matches.length >= limit) break;
      }
    }
  }
  return matches;
}
