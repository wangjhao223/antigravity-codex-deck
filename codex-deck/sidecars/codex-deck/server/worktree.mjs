import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 10 * 1024 * 1024;

function buildGitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

async function runGit(cwd, args) {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      env: buildGitEnv(),
      windowsHide: true,
      maxBuffer: MAX_BUFFER,
      encoding: 'utf8',
    });
    return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '', code: 0 };
  } catch (err) {
    return {
      ok: false,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? err.message ?? '',
      code: typeof err.code === 'number' ? err.code : 1,
    };
  }
}

function isDirectory(dirPath) {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export async function inspectGitRepo(rootPath) {
  if (!rootPath || !isDirectory(rootPath)) {
    return { isGitRepo: false, hasCommits: false, defaultBranch: null, headBranch: null };
  }

  const inside = await runGit(rootPath, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return { isGitRepo: false, hasCommits: false, defaultBranch: null, headBranch: null };
  }

  const headCheck = await runGit(rootPath, ['rev-parse', '--verify', 'HEAD']);
  const hasCommits = headCheck.ok;

  const symRef = await runGit(rootPath, ['symbolic-ref', '--short', 'HEAD']);
  const headBranch = symRef.ok ? symRef.stdout.trim() || null : null;

  let defaultBranch = null;
  const originHead = await runGit(rootPath, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (originHead.ok && originHead.stdout.trim()) {
    defaultBranch = originHead.stdout.trim().replace(/^origin\//, '');
  } else {
    const hasMain = await runGit(rootPath, ['show-ref', '--verify', '--quiet', 'refs/heads/main']);
    if (hasMain.ok) {
      defaultBranch = 'main';
    } else {
      const hasMaster = await runGit(rootPath, ['show-ref', '--verify', '--quiet', 'refs/heads/master']);
      if (hasMaster.ok) {
        defaultBranch = 'master';
      } else {
        defaultBranch = headBranch;
      }
    }
  }

  return {
    isGitRepo: true,
    hasCommits,
    defaultBranch,
    headBranch,
  };
}

export async function createThreadWorktree({ projectRootPath, threadId, dataDir }) {
  const repoInfo = await inspectGitRepo(projectRootPath);
  if (!repoInfo.isGitRepo || !repoInfo.hasCommits) {
    const err = new Error('Project must be a Git repository with at least one commit to use worktree mode');
    err.statusCode = 400;
    err.code = 'GIT_REPO_REQUIRED';
    throw err;
  }

  const projectHash = createHash('sha256').update(projectRootPath).digest('hex').slice(0, 12);
  const shortId = threadId.slice(0, 8);
  const worktreePath = join(dataDir, 'worktrees', projectHash, shortId);
  const branch = `codex-deck/${shortId}`;

  mkdirSync(dirname(worktreePath), { recursive: true });

  const addRes = await runGit(projectRootPath, [
    'worktree',
    'add',
    '-b',
    branch,
    worktreePath,
    'HEAD',
  ]);
  if (!addRes.ok) {
    const err = new Error(`Failed to create git worktree: ${addRes.stderr || addRes.stdout}`.trim());
    err.statusCode = 500;
    err.code = 'WORKTREE_CREATE_FAILED';
    throw err;
  }

  return { worktreePath, branch };
}

function mapPorcelainStatus(xy) {
  if (xy === '??') return 'untracked';
  const x = xy[0];
  const y = xy[1];
  if (x === 'R' || y === 'R') return 'renamed';
  if (x === 'C' || y === 'C') return 'copied';
  if (x === 'A' || y === 'A') return 'added';
  if (x === 'D' || y === 'D') return 'deleted';
  return 'modified';
}

function parsePorcelainZ(output) {
  if (!output) return [];
  const tokens = output.split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const xy = token.slice(0, 2);
    const filePath = token.slice(3);
    const status = mapPorcelainStatus(xy);
    if (xy[0] === 'R' || xy[0] === 'C') {
      // Porcelain v1 -z emits target path first, then original path.
      i += 1;
    }
    entries.push({ path: filePath, status });
  }
  return entries;
}

function parseNumstat(output) {
  const map = new Map();
  if (!output) return map;
  for (const line of output.split('\n')) {
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const addRaw = parts[0];
    const delRaw = parts[1];
    let filePath = parts.slice(2).join('\t');
    // Handle rename formatting: `dir/{old => new}` or `old => new`
    if (filePath.includes(' => ')) {
      const braceMatch = filePath.match(/^(.*)\{[^}]* => ([^}]*)\}(.*)$/);
      if (braceMatch) {
        filePath = `${braceMatch[1]}${braceMatch[2]}${braceMatch[3]}`.replace(/\/+/g, '/');
      } else {
        filePath = filePath.split(' => ').pop();
      }
    }
    const additions = addRaw === '-' ? 0 : Number.parseInt(addRaw, 10) || 0;
    const deletions = delRaw === '-' ? 0 : Number.parseInt(delRaw, 10) || 0;
    const prev = map.get(filePath) || { additions: 0, deletions: 0 };
    map.set(filePath, {
      additions: prev.additions + additions,
      deletions: prev.deletions + deletions,
    });
  }
  return map;
}

function buildUntrackedFileDiff(cwd, relPath, maxPreviewBytes = 64 * 1024) {
  const fullPath = resolve(cwd, relPath);
  if (!existsSync(fullPath)) {
    return { additions: 0, diffText: '' };
  }
  let stat;
  try {
    stat = statSync(fullPath);
  } catch {
    return { additions: 0, diffText: '' };
  }
  if (!stat.isFile()) {
    return { additions: 0, diffText: '' };
  }

  const rawBuf = readFileSync(fullPath);
  const sample = rawBuf.subarray(0, Math.min(rawBuf.length, 8192));
  if (sample.includes(0)) {
    return {
      additions: 0,
      diffText: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary files /dev/null and b/${relPath} differ\n`,
    };
  }

  const sliceBuf = rawBuf.length > maxPreviewBytes ? rawBuf.subarray(0, maxPreviewBytes) : rawBuf;
  const text = sliceBuf.toString('utf8');
  if (text.length === 0) {
    return {
      additions: 0,
      diffText: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n`,
    };
  }

  const endsWithNewline = text.endsWith('\n');
  const lines = text.split('\n');
  if (endsWithNewline) lines.pop();
  const count = lines.length;
  const body = lines.map((l) => `+${l}`).join('\n');
  const noNewlineNote = endsWithNewline ? '' : '\n\\ No newline at end of file';

  // Count full file lines for accurate additions summary if truncated
  let totalLines = count;
  if (rawBuf.length > maxPreviewBytes) {
    const fullText = rawBuf.toString('utf8');
    const fullLines = fullText.split('\n');
    if (fullText.endsWith('\n')) fullLines.pop();
    totalLines = fullLines.length;
  }

  return {
    additions: totalLines,
    diffText: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${count} @@\n${body}${noNewlineNote}\n`,
  };
}

function truncateUtf8(str, maxBytes) {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) {
    return { text: str, truncated: false };
  }
  let end = maxBytes;
  // Walk back to avoid splitting a multi-byte UTF-8 sequence.
  while (end > 0 && (buf[end] & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return {
    text: buf.subarray(0, end).toString('utf8'),
    truncated: true,
  };
}

export async function getWorktreeDiff(cwd, { maxBytes = 256 * 1024 } = {}) {
  const repoInfo = await inspectGitRepo(cwd);
  if (!repoInfo.isGitRepo) {
    return {
      isGitRepo: false,
      branch: null,
      files: [],
      summary: { filesChanged: 0, additions: 0, deletions: 0 },
      diff: '',
      truncated: false,
    };
  }

  let branch = repoInfo.headBranch;
  if (!branch && repoInfo.hasCommits) {
    const shaRes = await runGit(cwd, ['rev-parse', '--short', 'HEAD']);
    if (shaRes.ok) branch = shaRes.stdout.trim() || 'HEAD';
  }

  const statusRes = await runGit(cwd, ['-c', 'core.quotePath=false', 'status', '--porcelain=v1', '-uall', '-z']);
  const statusEntries = parsePorcelainZ(statusRes.stdout);

  let numstatMap;
  let trackedDiff = '';
  if (repoInfo.hasCommits) {
    const nsRes = await runGit(cwd, ['-c', 'core.quotePath=false', 'diff', '--numstat', 'HEAD']);
    numstatMap = parseNumstat(nsRes.stdout);
    const diffRes = await runGit(cwd, ['-c', 'core.quotePath=false', 'diff', 'HEAD']);
    trackedDiff = diffRes.stdout;
  } else {
    const nsUnstaged = await runGit(cwd, ['-c', 'core.quotePath=false', 'diff', '--numstat']);
    const nsStaged = await runGit(cwd, ['-c', 'core.quotePath=false', 'diff', '--numstat', '--cached']);
    numstatMap = parseNumstat(`${nsStaged.stdout}\n${nsUnstaged.stdout}`);
    const dStaged = await runGit(cwd, ['-c', 'core.quotePath=false', 'diff', '--cached']);
    const dUnstaged = await runGit(cwd, ['-c', 'core.quotePath=false', 'diff']);
    trackedDiff = `${dStaged.stdout}${dUnstaged.stdout}`;
  }

  const untrackedDiffParts = [];
  let untrackedBytesUsed = Buffer.byteLength(trackedDiff, 'utf8');
  const files = statusEntries.map((entry) => {
    if (entry.status === 'untracked') {
      const remaining = Math.max(4096, maxBytes - untrackedBytesUsed);
      const preview = buildUntrackedFileDiff(cwd, entry.path, Math.min(remaining, 64 * 1024));
      if (preview.diffText) {
        untrackedDiffParts.push(preview.diffText);
        untrackedBytesUsed += Buffer.byteLength(preview.diffText, 'utf8');
      }
      return {
        path: entry.path,
        status: entry.status,
        additions: preview.additions,
        deletions: 0,
      };
    }
    const stats = numstatMap.get(entry.path) || { additions: 0, deletions: 0 };
    return {
      path: entry.path,
      status: entry.status,
      additions: stats.additions,
      deletions: stats.deletions,
    };
  });

  const combined =
    trackedDiff && untrackedDiffParts.length > 0
      ? `${trackedDiff.endsWith('\n') ? trackedDiff : `${trackedDiff}\n`}${untrackedDiffParts.join('')}`
      : trackedDiff || untrackedDiffParts.join('');

  const { text: diff, truncated } = truncateUtf8(combined, maxBytes);

  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const file of files) {
    totalAdditions += file.additions;
    totalDeletions += file.deletions;
  }

  return {
    isGitRepo: true,
    branch,
    files,
    summary: {
      filesChanged: files.length,
      additions: totalAdditions,
      deletions: totalDeletions,
    },
    diff,
    truncated,
  };
}

export async function mergeThreadWorktree({ projectRootPath, worktreePath, branch, mode = 'merge' }) {
  if (mode !== 'merge' && mode !== 'patch') {
    const err = new Error(`Unsupported merge mode: ${mode}`);
    err.statusCode = 400;
    err.code = 'INVALID_MERGE_MODE';
    throw err;
  }

  if (mode === 'patch') {
    const mainHeadRes = await runGit(projectRootPath, ['rev-parse', 'HEAD']);
    const mainHead = mainHeadRes.ok ? mainHeadRes.stdout.trim() : 'HEAD';

    const mergeBaseRes = await runGit(worktreePath, ['merge-base', mainHead, 'HEAD']);
    const baseRef = mergeBaseRes.ok && mergeBaseRes.stdout.trim() ? mergeBaseRes.stdout.trim() : mainHead;

    const trackedPatchRes = await runGit(worktreePath, ['-c', 'core.quotePath=false', 'diff', baseRef]);
    const statusRes = await runGit(worktreePath, ['-c', 'core.quotePath=false', 'status', '--porcelain=v1', '-uall', '-z']);
    const entries = parsePorcelainZ(statusRes.stdout);

    const untrackedParts = [];
    for (const entry of entries) {
      if (entry.status === 'untracked') {
        const preview = buildUntrackedFileDiff(worktreePath, entry.path, 512 * 1024);
        if (preview.diffText) untrackedParts.push(preview.diffText);
      }
    }

    const basePatch = trackedPatchRes.stdout || '';
    const patch =
      basePatch && untrackedParts.length > 0
        ? `${basePatch.endsWith('\n') ? basePatch : `${basePatch}\n`}${untrackedParts.join('')}`
        : basePatch || untrackedParts.join('');

    return {
      ok: true,
      mode: 'patch',
      patch,
      message: patch.trim() ? '已生成统一 Patch 补丁' : '当前 Worktree 无改动',
    };
  }

  // mode === 'merge'
  const mainStatus = await runGit(projectRootPath, ['status', '--porcelain']);
  if (mainStatus.stdout.trim().length > 0) {
    return {
      ok: false,
      code: 'DIRTY_MAIN_WORKTREE',
      error: '主仓库存在未提交改动，请先提交/stash 或改用导出 Patch。',
    };
  }

  const wtStatus = await runGit(worktreePath, ['status', '--porcelain']);
  if (wtStatus.stdout.trim().length > 0) {
    const addRes = await runGit(worktreePath, ['add', '-A']);
    if (!addRes.ok) {
      return {
        ok: false,
        code: 'WORKTREE_STAGE_FAILED',
        error: addRes.stderr || addRes.stdout || 'Failed to stage worktree changes',
      };
    }
    const wtStatusAfterAdd = await runGit(worktreePath, ['status', '--porcelain']);
    if (wtStatusAfterAdd.stdout.trim().length > 0) {
      const commitRes = await runGit(worktreePath, [
        '-c',
        'user.name=Codex Deck',
        '-c',
        'user.email=codex-deck@local',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-m',
        `codex-deck: thread ${branch}`,
      ]);
      if (!commitRes.ok) {
        return {
          ok: false,
          code: 'WORKTREE_COMMIT_FAILED',
          error: commitRes.stderr || commitRes.stdout || 'Failed to commit worktree changes',
        };
      }
    }
  }

  const targetBranchRes = await runGit(projectRootPath, ['symbolic-ref', '--short', 'HEAD']);
  const targetBranch = targetBranchRes.ok && targetBranchRes.stdout.trim()
    ? targetBranchRes.stdout.trim()
    : 'HEAD';

  const mergeRes = await runGit(projectRootPath, ['merge', '--no-edit', branch]);
  if (!mergeRes.ok) {
    await runGit(projectRootPath, ['merge', '--abort']);
    return {
      ok: false,
      code: 'MERGE_CONFLICT',
      error: (mergeRes.stderr || mergeRes.stdout || 'Merge failed due to conflict').trim(),
    };
  }

  return {
    ok: true,
    mode: 'merge',
    targetBranch,
    message: `已成功合并 ${branch} 到 ${targetBranch}`,
  };
}

export async function removeThreadWorktree({ projectRootPath, worktreePath, branch }) {
  try {
    if (worktreePath) {
      const removeRes = await runGit(projectRootPath, ['worktree', 'remove', '--force', worktreePath]);
      if (!removeRes.ok && existsSync(worktreePath)) {
        // If directory exists but isn't registered (e.g. partial state), remove and prune.
        rmSync(worktreePath, { recursive: true, force: true });
      }
      await runGit(projectRootPath, ['worktree', 'prune']);
    }

    if (branch) {
      const refCheck = await runGit(projectRootPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
      if (refCheck.ok) {
        const delBranch = await runGit(projectRootPath, ['branch', '-D', branch]);
        if (!delBranch.ok) {
          return {
            ok: false,
            error: (delBranch.stderr || delBranch.stdout || 'Failed to delete branch').trim(),
          };
        }
      }
    }

    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}
