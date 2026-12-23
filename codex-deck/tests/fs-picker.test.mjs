import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  browseDirectory,
  isImageFilePath,
  openExternalUrl,
  saveUploadedFile,
  searchWorkspaceFilesFallback,
  validateExternalHttpUrl,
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

test('validateExternalHttpUrl strictly allows only http/https URLs without control chars', () => {
  assert.equal(
    validateExternalHttpUrl('https://example.com/path?a=1&b=2#section'),
    'https://example.com/path?a=1&b=2#section'
  );
  assert.equal(
    validateExternalHttpUrl("  http://localhost:3000/q?x=1&name=o'reilly  "),
    'http://localhost:3000/q?x=1&name=o%27reilly'
  );
  assert.equal(validateExternalHttpUrl(''), null);
  assert.equal(validateExternalHttpUrl('javascript:alert(1)'), null);
  assert.equal(validateExternalHttpUrl('file:///etc/passwd'), null);
  assert.equal(validateExternalHttpUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(validateExternalHttpUrl('https://example.com/\ninjected'), null);
  assert.equal(validateExternalHttpUrl('https://example.com/\x00null'), null);
  assert.equal(validateExternalHttpUrl('ftp://example.com/file'), null);
  assert.equal(validateExternalHttpUrl('/relative/path'), null);
});

test('openExternalUrl dispatches safe detached spawn commands across wsl, win32, darwin, and linux', async () => {
  const trickyUrl = "https://example.com/search?q=a&b=2&msg=it's$1;test#frag";
  const expectedSafeUrl = 'https://example.com/search?q=a&b=2&msg=it%27s$1;test#frag';
  const makeFakeSpawn = (calls, emitEvent = 'spawn') => (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.unref = () => { child.unrefCalled = true; };
    calls[calls.length - 1].child = child;
    queueMicrotask(() => {
      if (emitEvent === 'error') {
        child.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      } else {
        child.emit('spawn');
      }
    });
    return child;
  };

  // WSL2
  const wslCalls = [];
  await openExternalUrl(trickyUrl, {
    platform: 'linux',
    isWsl: true,
    findExecutableImpl: () => '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
    spawnImpl: makeFakeSpawn(wslCalls),
  });
  assert.equal(wslCalls.length, 1);
  assert.equal(wslCalls[0].cmd, '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe');
  assert.equal(wslCalls[0].opts.detached, true);
  assert.equal(wslCalls[0].opts.stdio, 'ignore');
  assert.equal(wslCalls[0].opts.shell, undefined);
  assert.equal(wslCalls[0].child.unrefCalled, true);
  assert.deepEqual(wslCalls[0].args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
  const decodedWsl = Buffer.from(wslCalls[0].args[3], 'base64').toString('utf16le');
  assert.equal(decodedWsl, `Start-Process -FilePath '${expectedSafeUrl}'`);

  // Windows
  const winCalls = [];
  await openExternalUrl(trickyUrl, {
    platform: 'win32',
    isWsl: false,
    spawnImpl: makeFakeSpawn(winCalls),
  });
  assert.equal(winCalls[0].cmd, 'powershell.exe');
  assert.equal(winCalls[0].opts.detached, true);
  assert.equal(winCalls[0].opts.shell, undefined);
  const decodedWin = Buffer.from(winCalls[0].args[3], 'base64').toString('utf16le');
  assert.equal(decodedWin, `Start-Process -FilePath '${expectedSafeUrl}'`);

  // macOS
  const macCalls = [];
  await openExternalUrl(trickyUrl, {
    platform: 'darwin',
    isWsl: false,
    spawnImpl: makeFakeSpawn(macCalls),
  });
  assert.equal(macCalls[0].cmd, 'open');
  assert.deepEqual(macCalls[0].args, [expectedSafeUrl]);
  assert.equal(macCalls[0].opts.detached, true);
  assert.equal(macCalls[0].opts.shell, undefined);

  // Native Linux
  const linuxCalls = [];
  await openExternalUrl(trickyUrl, {
    platform: 'linux',
    isWsl: false,
    spawnImpl: makeFakeSpawn(linuxCalls),
  });
  assert.equal(linuxCalls[0].cmd, 'xdg-open');
  assert.deepEqual(linuxCalls[0].args, [expectedSafeUrl]);
  assert.equal(linuxCalls[0].opts.detached, true);
  assert.equal(linuxCalls[0].opts.shell, undefined);

  // Rejects invalid schemes before spawning
  const badCalls = [];
  await assert.rejects(
    () => openExternalUrl('javascript:alert(1)', { spawnImpl: makeFakeSpawn(badCalls) }),
    (err) => err.statusCode === 400
  );
  assert.equal(badCalls.length, 0);

  // Surfaces spawn ENOENT cleanly without unhandled error event
  const errCalls = [];
  await assert.rejects(
    () => openExternalUrl('https://example.com', { platform: 'linux', isWsl: false, spawnImpl: makeFakeSpawn(errCalls, 'error') }),
    (err) => err.statusCode === 500 && /ENOENT/.test(err.message)
  );
});
