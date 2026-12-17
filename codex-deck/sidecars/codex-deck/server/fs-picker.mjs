import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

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
