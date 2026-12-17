import { spawn } from 'node:child_process';
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, extname, join, resolve } from 'node:path';

const WIN_EXTS = ['.cmd', '.exe', '.bat', ''];

function isExecutableFile(filePath, isWin) {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }
    if (!isWin) {
      accessSync(filePath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function resolveHomeDir(env) {
  if ('HOME' in env || 'USERPROFILE' in env) {
    return env.HOME || env.USERPROFILE || '';
  }
  return homedir();
}

function listNvmNodeBinDirs(home) {
  if (!home) {
    return [];
  }
  const nvmVersionsDir = join(home, '.nvm', 'versions', 'node');
  try {
    const entries = readdirSync(nvmVersionsDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((versionDir) => join(nvmVersionsDir, versionDir, 'bin'));
  } catch {
    return [];
  }
}

function getCandidateNames(isWin) {
  return isWin ? ['codex.cmd', 'codex.exe', 'codex.bat', 'codex'] : ['codex'];
}

function expandDirectCandidate(rawPath, isWin) {
  if (!rawPath) {
    return [];
  }
  const resolved = resolve(rawPath);
  if (!isWin || extname(resolved)) {
    return [resolved];
  }
  return WIN_EXTS.map((ext) => `${resolved}${ext}`);
}

/**
 * Search for the Codex CLI binary across CODEX_BIN, PATH, and standard user/system paths.
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ binPath: string | null, searched: string[] }}
 */
export function findCodexBinary(env = process.env) {
  const isWin = process.platform === 'win32';
  const searched = [];
  const seen = new Set();

  const tryCandidate = (candidatePath) => {
    if (!candidatePath || seen.has(candidatePath)) {
      return false;
    }
    seen.add(candidatePath);
    searched.push(candidatePath);
    return isExecutableFile(candidatePath, isWin);
  };

  if (env.CODEX_BIN) {
    for (const candidate of expandDirectCandidate(env.CODEX_BIN.trim(), isWin)) {
      if (tryCandidate(candidate)) {
        return { binPath: candidate, searched };
      }
    }
  }

  const dirs = [];
  const rawPath = env.PATH ?? env.Path ?? '';
  if (rawPath) {
    for (const entry of rawPath.split(delimiter)) {
      const trimmed = entry.trim();
      if (trimmed) {
        dirs.push(trimmed);
      }
    }
  }

  const home = resolveHomeDir(env);
  if (home) {
    dirs.push(
      join(home, '.npm-global', 'bin'),
      join(home, '.local', 'bin'),
      join(home, '.volta', 'bin'),
      join(home, '.cargo', 'bin'),
      ...listNvmNodeBinDirs(home),
    );
  }

  dirs.push('/usr/local/bin', '/opt/homebrew/bin');

  const appData = env.APPDATA || (isWin && home ? join(home, 'AppData', 'Roaming') : '');
  if (appData) {
    dirs.push(join(appData, 'npm'));
  }

  const names = getCandidateNames(isWin);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (tryCandidate(candidate)) {
        return { binPath: candidate, searched };
      }
    }
  }

  return { binPath: null, searched };
}

/**
 * Create a sanitized environment clone for spawning Codex child processes.
 * @param {Record<string, string | undefined>} [env]
 */
export function buildCodexEnv(env = process.env) {
  const next = { ...env };
  delete next.CODEX_THREAD_ID;
  delete next.CODEX_SESSION_ID;
  next.NO_COLOR = '1';
  return next;
}

/**
 * Probe Codex CLI version using `codex --version` with shell disabled.
 * @param {string | null | undefined} binPath
 * @param {Record<string, string | undefined>} [env]
 * @returns {Promise<{ ok: boolean, version: string | null, error: string | null }>}
 */
export async function probeCodexVersion(binPath, env = process.env) {
  if (!binPath) {
    return { ok: false, version: null, error: 'Codex binary not found' };
  }

  return new Promise((resolvePromise) => {
    let settled = false;
    let stdout = '';
    let stderr = '';

    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };

    let child;
    try {
      child = spawn(binPath, ['--version'], {
        env: buildCodexEnv(env),
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({ ok: false, version: null, error: err?.message || String(err) });
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore kill error on timeout
      }
      finish({ ok: false, version: null, error: 'Timed out running codex --version' });
    }, 5000);
    timer.unref?.();

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 16384) {
        stdout += chunk.toString('utf8');
      }
    });

    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 16384) {
        stderr += chunk.toString('utf8');
      }
    });

    child.on('error', (err) => {
      finish({ ok: false, version: null, error: err?.message || String(err) });
    });

    child.on('close', (code) => {
      const outLine = stdout.trim().split(/\r?\n/)[0]?.trim() || '';
      const errLine = stderr.trim().split(/\r?\n/)[0]?.trim() || '';
      if (code === 0) {
        finish({ ok: true, version: outLine || errLine || 'unknown', error: null });
      } else {
        finish({
          ok: false,
          version: null,
          error: errLine || outLine || `codex --version exited with code ${code}`,
        });
      }
    });
  });
}
