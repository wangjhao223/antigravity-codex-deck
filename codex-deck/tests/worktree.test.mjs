import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  createThreadWorktree,
  getWorktreeDiff,
  inspectGitRepo,
  mergeThreadWorktree,
  removeThreadWorktree,
} from '../sidecars/codex-deck/server/worktree.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'codex-deck-wt-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function initGitRepoWithCommit() {
  const repoDir = makeTempDir('codex-deck-repo-');
  git(repoDir, 'init', '-b', 'main');
  git(repoDir, 'config', 'user.name', 'Test User');
  git(repoDir, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(repoDir, 'README.md'), 'line 1\nline 2\n', 'utf8');
  git(repoDir, 'add', 'README.md');
  git(repoDir, 'commit', '-m', 'initial commit');
  return repoDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('worktree', () => {
  it('inspects non-git, empty-git, and committed-git directories accurately', async () => {
    const plainDir = makeTempDir();
    const plainInfo = await inspectGitRepo(plainDir);
    assert.equal(plainInfo.isGitRepo, false);
    assert.equal(plainInfo.hasCommits, false);

    const emptyRepo = makeTempDir();
    git(emptyRepo, 'init', '-b', 'main');
    const emptyInfo = await inspectGitRepo(emptyRepo);
    assert.equal(emptyInfo.isGitRepo, true);
    assert.equal(emptyInfo.hasCommits, false);
    assert.equal(emptyInfo.headBranch, 'main');

    const committedRepo = initGitRepoWithCommit();
    const committedInfo = await inspectGitRepo(committedRepo);
    assert.equal(committedInfo.isGitRepo, true);
    assert.equal(committedInfo.hasCommits, true);
    assert.equal(committedInfo.defaultBranch, 'main');
    assert.equal(committedInfo.headBranch, 'main');
  });

  it('creates isolated worktree under dataDir, tracks diff, exports patch, guards dirty main, merges, and cleans up', async () => {
    const repoDir = initGitRepoWithCommit();
    const dataDir = makeTempDir('codex-deck-data-');
    const threadId = '12345678-abcd-4000-8000-000000000001';

    const { worktreePath, branch } = await createThreadWorktree({
      projectRootPath: repoDir,
      threadId,
      dataDir,
    });

    assert.equal(branch, 'codex-deck/12345678');
    assert.equal(existsSync(worktreePath), true);
    assert.equal(resolve(worktreePath).startsWith(resolve(dataDir, 'worktrees')), true);
    assert.equal(resolve(worktreePath).startsWith(resolve(repoDir)), false);

    // Edit existing file and add untracked file inside worktree
    writeFileSync(join(worktreePath, 'README.md'), 'line 1\nline 2 updated\nline 3\n', 'utf8');
    writeFileSync(join(worktreePath, 'new-file.txt'), 'hello\nworld\n', 'utf8');

    // Main repository must stay completely clean
    assert.equal(git(repoDir, 'status', '--porcelain').trim(), '');

    // Check diff summary and unified diff
    const diffRes = await getWorktreeDiff(worktreePath);
    assert.equal(diffRes.isGitRepo, true);
    assert.equal(diffRes.branch, 'codex-deck/12345678');
    assert.equal(diffRes.truncated, false);
    assert.equal(diffRes.files.length, 2);
    assert.equal(diffRes.summary.filesChanged, 2);
    assert.equal(diffRes.summary.additions, 4);
    assert.equal(diffRes.summary.deletions, 1);
    assert.match(diffRes.diff, /\+line 2 updated/);
    assert.match(diffRes.diff, /\+hello/);

    // Truncation test with small maxBytes
    const smallDiff = await getWorktreeDiff(worktreePath, { maxBytes: 80 });
    assert.equal(smallDiff.truncated, true);
    assert.ok(Buffer.byteLength(smallDiff.diff, 'utf8') <= 80);

    // Commit one change in worktree and leave another uncommitted to test patch & merge
    git(worktreePath, 'add', 'README.md');
    git(worktreePath, '-c', 'user.name=Codex', '-c', 'user.email=codex@local', 'commit', '-m', 'wt commit');
    writeFileSync(join(worktreePath, 'second.txt'), 'extra line\n', 'utf8');

    // Dirty main repo must reject merge mode with DIRTY_MAIN_WORKTREE
    writeFileSync(join(repoDir, 'dirty.txt'), 'uncommitted\n', 'utf8');
    const dirtyMerge = await mergeThreadWorktree({
      projectRootPath: repoDir,
      worktreePath,
      branch,
      mode: 'merge',
    });
    assert.equal(dirtyMerge.ok, false);
    assert.equal(dirtyMerge.code, 'DIRTY_MAIN_WORKTREE');

    // Patch export still succeeds even when main repo is dirty and includes committed + untracked changes
    const patchRes = await mergeThreadWorktree({
      projectRootPath: repoDir,
      worktreePath,
      branch,
      mode: 'patch',
    });
    assert.equal(patchRes.ok, true);
    assert.equal(patchRes.mode, 'patch');
    assert.match(patchRes.patch, /line 2 updated/);
    assert.match(patchRes.patch, /new-file\.txt/);
    assert.match(patchRes.patch, /second\.txt/);

    // Clean main repo and perform actual merge
    rmSync(join(repoDir, 'dirty.txt'));
    const cleanMerge = await mergeThreadWorktree({
      projectRootPath: repoDir,
      worktreePath,
      branch,
      mode: 'merge',
    });
    assert.equal(cleanMerge.ok, true);
    assert.equal(cleanMerge.mode, 'merge');
    assert.equal(cleanMerge.targetBranch, 'main');
    assert.match(readFileSync(join(repoDir, 'README.md'), 'utf8'), /line 2 updated/);
    assert.equal(readFileSync(join(repoDir, 'new-file.txt'), 'utf8'), 'hello\nworld\n');
    assert.equal(readFileSync(join(repoDir, 'second.txt'), 'utf8'), 'extra line\n');

    // Cleanup worktree and temporary branch
    const cleanup = await removeThreadWorktree({
      projectRootPath: repoDir,
      worktreePath,
      branch,
    });
    assert.equal(cleanup.ok, true);
    assert.equal(existsSync(worktreePath), false);
    const branches = git(repoDir, 'branch');
    assert.equal(branches.includes(branch), false);
  });

  it('aborts cleanly on merge conflict and returns MERGE_CONFLICT', async () => {
    const repoDir = initGitRepoWithCommit();
    const dataDir = makeTempDir('codex-deck-data-conflict-');
    const threadId = 'abcdef12-0000-0000-0000-000000000002';

    const { worktreePath, branch } = await createThreadWorktree({
      projectRootPath: repoDir,
      threadId,
      dataDir,
    });

    // Diverging edits on line 1
    writeFileSync(join(worktreePath, 'README.md'), 'worktree line 1\nline 2\n', 'utf8');
    writeFileSync(join(repoDir, 'README.md'), 'main line 1\nline 2\n', 'utf8');
    git(repoDir, 'add', 'README.md');
    git(repoDir, 'commit', '-m', 'main change');

    const conflictMerge = await mergeThreadWorktree({
      projectRootPath: repoDir,
      worktreePath,
      branch,
      mode: 'merge',
    });
    assert.equal(conflictMerge.ok, false);
    assert.equal(conflictMerge.code, 'MERGE_CONFLICT');
    // Main repo should not be stuck in MERGE_HEAD state
    assert.equal(git(repoDir, 'status', '--porcelain').trim(), '');

    await removeThreadWorktree({ projectRootPath: repoDir, worktreePath, branch });
  });

  it('rejects worktree creation for non-git or commitless directories', async () => {
    const plainDir = makeTempDir();
    const dataDir = makeTempDir();
    await assert.rejects(
      () =>
        createThreadWorktree({
          projectRootPath: plainDir,
          threadId: 'thread-non-git',
          dataDir,
        }),
      (err) => err.statusCode === 400
    );
  });
});
