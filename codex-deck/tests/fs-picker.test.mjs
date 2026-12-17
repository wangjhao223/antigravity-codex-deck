import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  browseDirectory,
  isImageFilePath,
  saveUploadedFile,
  searchWorkspaceFilesFallback,
} from '../sidecars/codex-deck/server/fs-picker.mjs';
import { startHttpServer } from '../sidecars/codex-deck/server/http.mjs';

test('browseDirectory lists subdirectories, git markers, hidden toggle, and errors on invalid paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-deck-fs-picker-'));
  try {
    const repoDir = join(root, 'my-repo');
    const plainDir = join(root, 'plain-folder');
    const hiddenDir = join(root, '.hidden-dir');
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    mkdirSync(plainDir, { recursive: true });
    mkdirSync(hiddenDir, { recursive: true });
    writeFileSync(join(root, 'note.txt'), 'not a directory');

    const res = browseDirectory({ dirPath: root, showHidden: false });
    assert.equal(res.currentPath, root);
    assert.equal(res.isGitRepo, false);
    assert.ok(res.parentPath);
    assert.deepEqual(
      res.directories.map((d) => ({ name: d.name, isGitRepo: d.isGitRepo })),
      [
        { name: 'my-repo', isGitRepo: true },
        { name: 'plain-folder', isGitRepo: false },
      ]
    );

    const withHidden = browseDirectory({ dirPath: root, showHidden: true });
    assert.ok(withHidden.directories.some((d) => d.name === '.hidden-dir'));

    assert.throws(() => browseDirectory({ dirPath: 'relative/path' }), (err) => err.statusCode === 400);
    assert.throws(() => browseDirectory({ dirPath: join(root, 'missing-dir') }), (err) => err.statusCode === 404);
    assert.throws(() => browseDirectory({ dirPath: join(root, 'note.txt') }), (err) => err.statusCode === 400);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP /api/fs/browse and /api/fs/pick-directory enforce token auth and forward parameters', async () => {
  const calls = [];
  const mockOrchestrator = {
    async browseDirectory(params) {
      calls.push(['browse', params]);
      return { currentPath: params.path || '/tmp', parentPath: '/', isGitRepo: false, shortcuts: [], directories: [] };
    },
    async pickDirectory(params) {
      calls.push(['pick', params]);
      return { supported: true, cancelled: false, path: '/tmp/chosen' };
    },
  };
  const publicDir = mkdtempSync(join(tmpdir(), 'codex-deck-fs-pub-'));
  writeFileSync(join(publicDir, 'index.html'), '<html></html>');
  const token = 'fs-test-token';
  const srv = await startHttpServer({
    orchestrator: mockOrchestrator,
    bus: { addClient() {} },
    publicDir,
    port: 0,
    token,
  });

  try {
    const unauth = await fetch(`${srv.origin}/api/fs/browse`);
    assert.equal(unauth.status, 401);

    const browseRes = await fetch(`${srv.origin}/api/fs/browse?path=%2Ftmp&showHidden=1`, {
      headers: { 'x-sidecar-token': token },
    });
    assert.equal(browseRes.status, 200);
    const browseJson = await browseRes.json();
    assert.equal(browseJson.currentPath, '/tmp');

    const pickRes = await fetch(`${srv.origin}/api/fs/pick-directory`, {
      method: 'POST',
      headers: { 'x-sidecar-token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ initialPath: '/tmp' }),
    });
    assert.equal(pickRes.status, 200);
    const pickJson = await pickRes.json();
    assert.equal(pickJson.path, '/tmp/chosen');

    assert.deepEqual(calls, [
      ['browse', { path: '/tmp', showHidden: true }],
      ['pick', { initialPath: '/tmp' }],
    ]);
  } finally {
    await srv.close();
    rmSync(publicDir, { recursive: true, force: true });
  }
});

test('saveUploadedFile and searchWorkspaceFilesFallback handle uploads, images, and workspace search', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-deck-upload-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(dir, 'src', 'router.mjs'), 'export default 1;\n');
    writeFileSync(join(dir, 'node_modules', 'pkg', 'router.mjs'), 'ignored');

    assert.equal(isImageFilePath('/tmp/demo.PNG'), true);
    assert.equal(isImageFilePath('/tmp/demo.mjs'), false);

    const saved = saveUploadedFile({
      dataDir: dir,
      name: 'screen.png',
      base64: Buffer.from('fake-png-bytes').toString('base64'),
      mimeType: 'image/png',
    });
    assert.equal(saved.isImage, true);
    assert.equal(saved.size, 14);
    assert.match(saved.path, /uploads\/.*screen\.png$/);

    const matches = searchWorkspaceFilesFallback({ root: dir, query: 'router' });
    assert.equal(matches.length, 1);
    assert.equal(matches[0].relPath, 'src/router.mjs');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
