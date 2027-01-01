import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  PERMISSION_MODES,
  createEvent,
  mapPermissionMode,
} from '../sidecars/codex-deck/providers/interface.mjs';
import {
  buildCodexEnv,
  findCodexBinary,
  probeCodexVersion,
} from '../sidecars/codex-deck/providers/codex-env.mjs';
import {
  CodexAppServerAdapter,
  formatAppServerError,
  normalizeAppServerNotification,
  normalizeAppServerRequest,
  normalizeModelRecord,
} from '../sidecars/codex-deck/providers/codex-app-server.mjs';
import {
  CodexExecAdapter,
  parseExecJsonLine,
} from '../sidecars/codex-deck/providers/codex-exec.mjs';
import { createCodexProvider } from '../sidecars/codex-deck/providers/index.mjs';
import {
  mergeModelCatalogWithBuiltin,
  parseModelCatalogPathFromToml,
  prepareRuntimeModelCatalogOverlay,
  resolveBaseModelSlug,
} from '../sidecars/codex-deck/providers/model-catalog-sync.mjs';

function makeTempDir(prefix = 'codex-deck-prov-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeExecutableWrapper(dir, name, jsContent) {
  const jsPath = join(dir, `${name}.mjs`);
  const wrapperPath = join(dir, name);
  writeFileSync(jsPath, jsContent, 'utf8');
  writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, 'utf8');
  chmodSync(wrapperPath, 0o755);
  return wrapperPath;
}

test('interface: PERMISSION_MODES, createEvent, and mapPermissionMode', () => {
  assert.deepEqual(PERMISSION_MODES, [
    'read-only',
    'supervised',
    'workspace-write',
    'full-access',
  ]);

  const ev = createEvent('text_delta', { text: 'hello' });
  assert.equal(typeof ev.id, 'string');
  assert.ok(ev.id.length > 0);
  assert.equal(typeof ev.ts, 'number');
  assert.equal(ev.type, 'text_delta');
  assert.equal(ev.text, 'hello');

  assert.deepEqual(mapPermissionMode('read-only'), {
    sandboxMode: 'read-only',
    approvalPolicy: 'on-request',
    sandboxPolicy: { type: 'readOnly', networkAccess: false },
  });

  assert.deepEqual(mapPermissionMode('supervised'), {
    sandboxMode: 'workspace-write',
    approvalPolicy: 'on-request',
    sandboxPolicy: {
      type: 'workspaceWrite',
      writableRoots: [],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  });

  assert.deepEqual(mapPermissionMode('workspace-write'), {
    sandboxMode: 'workspace-write',
    approvalPolicy: 'never',
    sandboxPolicy: {
      type: 'workspaceWrite',
      writableRoots: [],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  });

  assert.deepEqual(mapPermissionMode('full-access'), {
    sandboxMode: 'danger-full-access',
    approvalPolicy: 'never',
    sandboxPolicy: { type: 'dangerFullAccess' },
  });

  // Verify returned sandboxPolicy is not shared mutable state
  const a = mapPermissionMode('supervised');
  const b = mapPermissionMode('supervised');
  a.sandboxPolicy.writableRoots.push('/tmp');
  assert.deepEqual(b.sandboxPolicy.writableRoots, []);
});

test('codex-env: findCodexBinary discovers CODEX_BIN, PATH, and standard home locations', () => {
  const root = makeTempDir();
  try {
    const customBin = join(root, 'custom-codex');
    const pathDir = join(root, 'path-bin');
    const fakeHome = join(root, 'home');
    const npmGlobalBin = join(fakeHome, '.npm-global', 'bin');
    const nvmBinV20 = join(fakeHome, '.nvm', 'versions', 'node', 'v20.1.0', 'bin');
    const nvmBinV22 = join(fakeHome, '.nvm', 'versions', 'node', 'v22.5.0', 'bin');

    mkdirSync(pathDir, { recursive: true });
    mkdirSync(npmGlobalBin, { recursive: true });
    mkdirSync(nvmBinV20, { recursive: true });
    mkdirSync(nvmBinV22, { recursive: true });

    // Non-executable file should be ignored
    const nonExec = join(pathDir, 'codex');
    writeFileSync(nonExec, '#!/bin/sh\n', 'utf8');
    chmodSync(nonExec, 0o644);

    // Executable in ~/.nvm/versions/node/v22.5.0/bin and v20.1.0/bin
    const nvmCodex20 = join(nvmBinV20, 'codex');
    const nvmCodex22 = join(nvmBinV22, 'codex');
    writeFileSync(nvmCodex20, '#!/bin/sh\n', 'utf8');
    writeFileSync(nvmCodex22, '#!/bin/sh\n', 'utf8');
    chmodSync(nvmCodex20, 0o755);
    chmodSync(nvmCodex22, 0o755);

    const foundNvm = findCodexBinary({ HOME: fakeHome, PATH: pathDir });
    assert.equal(foundNvm.binPath, nvmCodex22);
    assert.ok(foundNvm.searched.includes(nonExec));

    // ~/.npm-global/bin takes precedence over nvm
    const npmCodex = join(npmGlobalBin, 'codex');
    writeFileSync(npmCodex, '#!/bin/sh\n', 'utf8');
    chmodSync(npmCodex, 0o755);

    const foundNpm = findCodexBinary({ HOME: fakeHome, PATH: pathDir });
    assert.equal(foundNpm.binPath, npmCodex);

    // PATH executable takes precedence over ~/.npm-global/bin
    chmodSync(nonExec, 0o755);
    const foundPath = findCodexBinary({ HOME: fakeHome, PATH: pathDir });
    assert.equal(foundPath.binPath, nonExec);

    // CODEX_BIN takes highest precedence
    writeFileSync(customBin, '#!/bin/sh\n', 'utf8');
    chmodSync(customBin, 0o755);
    const foundCustom = findCodexBinary({
      CODEX_BIN: customBin,
      HOME: fakeHome,
      PATH: pathDir,
    });
    assert.equal(foundCustom.binPath, customBin);

    // Missing case returns null + searched list
    const emptyHome = join(root, 'empty-home');
    mkdirSync(emptyHome, { recursive: true });
    const notFound = findCodexBinary({ HOME: emptyHome, PATH: join(root, 'missing-dir') });
    assert.equal(notFound.binPath, null);
    assert.ok(notFound.searched.some((p) => p.includes('.npm-global')));
    assert.ok(notFound.searched.some((p) => p.includes('.local')));
    assert.ok(notFound.searched.some((p) => p.includes('.volta')));
    assert.ok(notFound.searched.some((p) => p.includes('.cargo')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('codex-env: buildCodexEnv strips session vars, sets NO_COLOR=1, and does not mutate input', () => {
  const original = {
    PATH: '/usr/bin',
    CODEX_THREAD_ID: 'thr_123',
    CODEX_SESSION_ID: 'ses_456',
    NO_COLOR: '0',
    CUSTOM: 'keep',
  };
  const sanitized = buildCodexEnv(original);
  assert.equal('CODEX_THREAD_ID' in sanitized, false);
  assert.equal('CODEX_SESSION_ID' in sanitized, false);
  assert.equal(sanitized.NO_COLOR, '1');
  assert.equal(sanitized.CUSTOM, 'keep');
  assert.equal(original.CODEX_THREAD_ID, 'thr_123');
  assert.equal(original.CODEX_SESSION_ID, 'ses_456');
  assert.equal(original.NO_COLOR, '0');
});

test('codex-env: probeCodexVersion probes --version safely', async () => {
  const root = makeTempDir();
  try {
    const mockBin = writeExecutableWrapper(
      root,
      'codex',
      `if (process.argv.includes('--version')) {
        console.log('codex-cli 0.178.0');
        process.exit(0);
      }
      process.exit(1);`,
    );
    const ok = await probeCodexVersion(mockBin, { PATH: '' });
    assert.deepEqual(ok, { ok: true, version: 'codex-cli 0.178.0', error: null });

    const missing = await probeCodexVersion(join(root, 'nonexistent'), { PATH: '' });
    assert.equal(missing.ok, false);
    assert.equal(missing.version, null);
    assert.ok(missing.error);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('normalizeAppServerNotification maps streaming, fallback, usage, error, and completion events', () => {
  const ctx = {};

  const turnStarted = normalizeAppServerNotification(
    { method: 'turn/started', params: { threadId: 't1', turn: { id: 'turn_1' } } },
    ctx,
  );
  assert.equal(turnStarted.providerTurnId, 'turn_1');
  assert.deepEqual(turnStarted.events, []);

  const r1 = normalizeAppServerNotification(
    {
      method: 'item/reasoning/summaryTextDelta',
      params: { threadId: 't1', turnId: 'turn_1', itemId: 'rs_1', delta: 'Thinking...' },
    },
    ctx,
  );
  assert.equal(r1.events[0].type, 'thinking_delta');
  assert.equal(r1.events[0].text, 'Thinking...');

  const r2 = normalizeAppServerNotification(
    {
      method: 'item/reasoning/textDelta',
      params: { threadId: 't1', turnId: 'turn_1', itemId: 'rs_1', delta: ' more' },
    },
    ctx,
  );
  assert.equal(r2.events[0].type, 'thinking_delta');
  assert.equal(r2.events[0].text, ' more');

  const d1 = normalizeAppServerNotification(
    {
      method: 'item/agentMessage/delta',
      params: { threadId: 't1', turnId: 'turn_1', itemId: 'msg_1', delta: 'Hello ' },
    },
    ctx,
  );
  assert.equal(d1.events[0].type, 'text_delta');
  assert.equal(d1.events[0].text, 'Hello ');

  // Completed agentMessage with prior delta should NOT duplicate text_delta
  const m1Done = normalizeAppServerNotification(
    {
      method: 'item/completed',
      params: { item: { id: 'msg_1', type: 'agentMessage', text: 'Hello ' } },
    },
    ctx,
  );
  assert.deepEqual(m1Done.events, []);

  // Completed agentMessage WITHOUT prior delta MUST emit fallback text_delta
  const m2Done = normalizeAppServerNotification(
    {
      method: 'item/completed',
      params: { item: { id: 'msg_2', type: 'agentMessage', text: 'Fallback body' } },
    },
    ctx,
  );
  assert.equal(m2Done.events.length, 1);
  assert.equal(m2Done.events[0].type, 'text_delta');
  assert.equal(m2Done.events[0].text, 'Fallback body');

  // Command execution lifecycle
  const cmdStart = normalizeAppServerNotification(
    {
      method: 'item/started',
      params: {
        item: { id: 'cmd_1', type: 'commandExecution', command: 'npm test', cwd: '/repo' },
      },
    },
    ctx,
  );
  assert.equal(cmdStart.events[0].type, 'command_start');
  assert.equal(cmdStart.events[0].callId, 'cmd_1');
  assert.equal(cmdStart.events[0].command, 'npm test');
  assert.equal(cmdStart.events[0].cwd, '/repo');

  const cmdOut = normalizeAppServerNotification(
    {
      method: 'item/commandExecution/outputDelta',
      params: { itemId: 'cmd_1', delta: 'PASS\n' },
    },
    ctx,
  );
  assert.equal(cmdOut.events[0].type, 'command_output');
  assert.equal(cmdOut.events[0].callId, 'cmd_1');
  assert.equal(cmdOut.events[0].chunk, 'PASS\n');

  const cmdEnd = normalizeAppServerNotification(
    {
      method: 'item/completed',
      params: { item: { id: 'cmd_1', type: 'commandExecution', exitCode: 0 } },
    },
    ctx,
  );
  assert.equal(cmdEnd.events[0].type, 'command_end');
  assert.equal(cmdEnd.events[0].callId, 'cmd_1');
  assert.equal(cmdEnd.events[0].exitCode, 0);

  // Other tool started -> status
  const mcpStart = normalizeAppServerNotification(
    {
      method: 'item/started',
      params: { item: { id: 'mcp_1', type: 'mcpToolCall', server: 'docs', tool: 'search' } },
    },
    ctx,
  );
  assert.equal(mcpStart.events[0].type, 'status');
  assert.match(mcpStart.events[0].message, /docs\/search/);

  // File changes
  const fc = normalizeAppServerNotification(
    {
      method: 'item/completed',
      params: {
        item: {
          id: 'fc_1',
          type: 'fileChange',
          changes: [
            { path: 'a.js', kind: { type: 'add' }, diff: '+a' },
            { path: 'b.js', kind: { type: 'update', move_path: null }, diff: '-b\n+c' },
            { path: 'c.js', kind: { type: 'delete' } },
          ],
        },
      },
    },
    ctx,
  );
  assert.equal(fc.events.length, 3);
  assert.equal(fc.events[0].kind, 'create');
  assert.equal(fc.events[0].path, 'a.js');
  assert.equal(fc.events[0].diff, '+a');
  assert.equal(fc.events[1].kind, 'modify');
  assert.equal(fc.events[2].kind, 'delete');

  // Token usage
  const usageRes = normalizeAppServerNotification(
    {
      method: 'thread/tokenUsage/updated',
      params: {
        tokenUsage: {
          total: { inputTokens: 200, cachedInputTokens: 50, outputTokens: 80 },
          last: { inputTokens: 100, cachedInputTokens: 25, outputTokens: 40 },
        },
      },
    },
    ctx,
  );
  assert.deepEqual(usageRes.usage, {
    inputTokens: 200,
    outputTokens: 80,
    cachedTokens: 50,
    isCumulative: true,
    lastInputTokens: 100,
    lastOutputTokens: 40,
    lastCachedTokens: 25,
  });

  // Retrying vs fatal error
  const retryErr = normalizeAppServerNotification(
    {
      method: 'error',
      params: { willRetry: true, error: { message: 'Temporary rate limit' } },
    },
    ctx,
  );
  assert.equal(retryErr.error, undefined);
  assert.equal(retryErr.events[0].type, 'status');

  const fatalErr = normalizeAppServerNotification(
    {
      method: 'error',
      params: { willRetry: false, error: { message: 'Auth failed' } },
    },
    ctx,
  );
  assert.equal(fatalErr.error, 'Auth failed');

  // turn/completed mapping
  const doneOk = normalizeAppServerNotification(
    { method: 'turn/completed', params: { turn: { id: 'turn_1', status: 'completed' } } },
    ctx,
  );
  assert.deepEqual(doneOk.turnDone, { status: 'completed' });

  const doneAborted = normalizeAppServerNotification(
    { method: 'turn/completed', params: { turn: { id: 'turn_1', status: 'interrupted' } } },
    ctx,
  );
  assert.deepEqual(doneAborted.turnDone, { status: 'aborted' });

  const doneFailed = normalizeAppServerNotification(
    {
      method: 'turn/completed',
      params: { turn: { id: 'turn_1', status: 'failed', error: { message: 'Boom' } } },
    },
    ctx,
  );
  assert.deepEqual(doneFailed.turnDone, { status: 'failed', error: 'Boom' });

  // additionalDetails preserved cleanly without duplicating when already inside message
  assert.equal(formatAppServerError('  trimmed  ', 'fallback'), 'trimmed');
  assert.equal(formatAppServerError({ message: '   ', additionalDetails: 'details only' }), 'details only');
  assert.equal(formatAppServerError(null, 'fallback msg'), 'fallback msg');

  const fatalWithDetails = normalizeAppServerNotification(
    {
      method: 'error',
      params: {
        willRetry: false,
        error: {
          message: 'unexpected status 502 Bad Gateway',
          additionalDetails: 'upstream connect error: reset by peer',
        },
      },
    },
    ctx,
  );
  assert.equal(
    fatalWithDetails.error,
    'unexpected status 502 Bad Gateway\nupstream connect error: reset by peer',
  );

  const fatalDupDetails = normalizeAppServerNotification(
    {
      method: 'error',
      params: {
        willRetry: false,
        error: {
          message: 'HTTP 502: upstream timeout',
          additionalDetails: 'upstream timeout',
        },
      },
    },
    ctx,
  );
  assert.equal(fatalDupDetails.error, 'HTTP 502: upstream timeout');

  const doneFailedDetails = normalizeAppServerNotification(
    {
      method: 'turn/completed',
      params: {
        turn: {
          id: 'turn_2',
          status: 'failed',
          error: {
            message: 'Request failed',
            additionalDetails: 'status=502 body=<html>Bad Gateway</html>',
          },
        },
      },
    },
    ctx,
  );
  assert.deepEqual(doneFailedDetails.turnDone, {
    status: 'failed',
    error: 'Request failed\nstatus=502 body=<html>Bad Gateway</html>',
  });

  const compactionFailedDetails = normalizeAppServerNotification(
    {
      method: 'item/completed',
      params: {
        item: {
          id: 'cmp_1',
          type: 'contextCompaction',
          status: 'failed',
          error: {
            message: 'Compaction failed',
            additionalDetails: 'context window exceeded',
          },
        },
      },
    },
    ctx,
  );
  assert.equal(compactionFailedDetails.events[0].error, 'Compaction failed\ncontext window exceeded');
  assert.deepEqual(compactionFailedDetails.compactionDone, {
    status: 'failed',
    error: 'Compaction failed\ncontext window exceeded',
  });
});

test('normalizeAppServerRequest maps command, network, file_change, permissions, and legacy approvals', () => {
  const cmdReq = normalizeAppServerRequest({
    id: 11,
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 't1', turnId: 'u1', itemId: 'i1', command: 'rm -rf dist' },
  });
  assert.equal(cmdReq.approvalId, '11');
  assert.equal(cmdReq.kind, 'command');
  assert.match(cmdReq.summary, /rm -rf dist/);
  assert.deepEqual(cmdReq.respondPayload('allow'), { decision: 'accept' });
  assert.deepEqual(cmdReq.respondPayload('deny'), { decision: 'decline' });

  const netReq = normalizeAppServerRequest({
    id: 12,
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'i2',
      command: 'curl https://example.com',
      networkApprovalContext: { host: 'example.com', protocol: 'https' },
    },
  });
  assert.equal(netReq.kind, 'network');
  assert.deepEqual(netReq.respondPayload('allow'), { decision: 'accept' });

  const fileReq = normalizeAppServerRequest({
    id: 13,
    method: 'item/fileChange/requestApproval',
    params: { threadId: 't1', turnId: 'u1', itemId: 'i3', grantRoot: '/repo' },
  });
  assert.equal(fileReq.kind, 'file_write');
  assert.deepEqual(fileReq.respondPayload('allow'), { decision: 'accept' });
  assert.deepEqual(fileReq.respondPayload('deny'), { decision: 'decline' });

  const perms = { network: { enabled: true } };
  const permReq = normalizeAppServerRequest({
    id: 14,
    method: 'item/permissions/requestApproval',
    params: { threadId: 't1', turnId: 'u1', itemId: 'i4', permissions: perms },
  });
  assert.equal(permReq.kind, 'network');
  assert.deepEqual(permReq.respondPayload('allow'), { permissions: perms, scope: 'turn' });
  assert.deepEqual(permReq.respondPayload('deny'), { permissions: {}, scope: 'turn' });

  const fsPermReq = normalizeAppServerRequest({
    id: 15,
    method: 'item/permissions/requestApproval',
    params: {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'i5',
      permissions: { fileSystem: { write: ['/tmp'] } },
    },
  });
  assert.equal(fsPermReq.kind, 'file_write');

  const legacyCmd = normalizeAppServerRequest({
    id: 16,
    method: 'execCommandApproval',
    params: { conversationId: 't1', callId: 'c1', command: ['git', 'status'] },
  });
  assert.equal(legacyCmd.kind, 'command');
  assert.deepEqual(legacyCmd.respondPayload('allow'), { decision: 'approved' });
  assert.deepEqual(legacyCmd.respondPayload('deny'), { decision: 'denied' });

  const legacyPatch = normalizeAppServerRequest({
    id: 17,
    method: 'applyPatchApproval',
    params: { conversationId: 't1', callId: 'c2', reason: 'Apply patch' },
  });
  assert.equal(legacyPatch.kind, 'file_write');
  assert.deepEqual(legacyPatch.respondPayload('allow'), { decision: 'approved' });
  assert.deepEqual(legacyPatch.respondPayload('deny'), { decision: 'denied' });

  assert.equal(normalizeAppServerRequest({ id: 18, method: 'unknown/method', params: {} }), null);
});

test('parseExecJsonLine parses NDJSON lines defensively', () => {
  assert.deepEqual(parseExecJsonLine(''), { events: [] });
  assert.deepEqual(parseExecJsonLine('not json at all'), { events: [] });

  const started = parseExecJsonLine(
    JSON.stringify({ type: 'thread.started', thread_id: 'thr_exec_1' }),
  );
  assert.equal(started.providerThreadId, 'thr_exec_1');

  const reasoning = parseExecJsonLine(
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'r1', type: 'reasoning', text: 'Analyzing code' },
    }),
  );
  assert.equal(reasoning.events[0].type, 'thinking_delta');
  assert.equal(reasoning.events[0].text, 'Analyzing code');

  const msg = parseExecJsonLine(
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'm1', type: 'agent_message', text: 'Done!' },
    }),
  );
  assert.equal(msg.events[0].type, 'text_delta');
  assert.equal(msg.events[0].text, 'Done!');

  const cmdStart = parseExecJsonLine(
    JSON.stringify({
      type: 'item.started',
      item: { id: 'c1', type: 'command_execution', command: 'ls -la' },
    }),
  );
  assert.equal(cmdStart.events[0].type, 'command_start');
  assert.equal(cmdStart.events[0].callId, 'c1');

  const cmdDone = parseExecJsonLine(
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'c1',
        type: 'command_execution',
        aggregated_output: 'file.txt\n',
        exit_code: 0,
      },
    }),
  );
  assert.equal(cmdDone.events[0].type, 'command_output');
  assert.equal(cmdDone.events[0].chunk, 'file.txt\n');
  assert.equal(cmdDone.events[1].type, 'command_end');
  assert.equal(cmdDone.events[1].exitCode, 0);

  const fileChange = parseExecJsonLine(
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'f1',
        type: 'file_change',
        changes: [
          { path: 'new.js', kind: 'add' },
          { path: 'old.js', kind: 'delete' },
          { path: 'mod.js', kind: 'update' },
        ],
      },
    }),
  );
  assert.deepEqual(
    fileChange.events.map((e) => [e.path, e.kind]),
    [
      ['new.js', 'create'],
      ['old.js', 'delete'],
      ['mod.js', 'modify'],
    ],
  );

  const completed = parseExecJsonLine(
    JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 150, cached_input_tokens: 30, output_tokens: 40 },
    }),
  );
  assert.deepEqual(completed.usage, { inputTokens: 150, outputTokens: 40, cachedTokens: 30 });
  assert.deepEqual(completed.turnDone, { status: 'completed' });

  const failed = parseExecJsonLine(
    JSON.stringify({
      type: 'turn.failed',
      error: { message: 'Quota exceeded' },
    }),
  );
  assert.equal(failed.error, 'Quota exceeded');
  assert.deepEqual(failed.turnDone, { status: 'failed', error: 'Quota exceeded' });
});

test('CodexAppServerAdapter end-to-end: auth, models, approvals, steer, abort, and crash self-healing', async () => {
  const root = makeTempDir();
  const stateFile = join(root, 'state.json');
  const logFile = join(root, 'rpc-log.jsonl');
  writeFileSync(
    stateFile,
    JSON.stringify({ bootCount: 0, accountMode: 'custom-null', crashFirstTurn: false }),
    'utf8',
  );

  const mockScript = `
    import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
    import readline from 'node:readline';

    const statePath = ${JSON.stringify(stateFile)};
    const logPath = ${JSON.stringify(logFile)};

    if (process.argv.includes('--version')) {
      console.log('codex-cli 0.178.0');
      process.exit(0);
    }

    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    state.bootCount += 1;
    writeFileSync(statePath, JSON.stringify(state), 'utf8');
    const boot = state.bootCount;

    function send(obj) {
      process.stdout.write(JSON.stringify(obj) + '\\n');
    }

    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    let pendingApprovalTimer = null;

    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      appendFileSync(logPath, JSON.stringify({ boot, msg }) + '\\n', 'utf8');

      // Response to our server approval request
      if (msg.id === 9001 && !msg.method) {
        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: {
            threadId: 'prov_thr_1',
            turnId: 'prov_turn_1',
            itemId: 'item_msg_1',
            delta: 'Approved:' + msg.result.decision,
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId: 'prov_thr_1',
            turnId: 'prov_turn_1',
            item: { id: 'item_msg_1', type: 'agentMessage', text: 'Approved:' + msg.result.decision },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: 'prov_thr_1',
            turnId: 'prov_turn_1',
            tokenUsage: { total: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 30 } },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId: 'prov_thr_1', turn: { id: 'prov_turn_1', status: 'completed' } },
        });
        return;
      }

      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { userAgent: 'codex-deck/0.178.0', codexHome: '/mock/.codex' },
        });
      } else if (msg.method === 'account/read') {
        const cur = JSON.parse(readFileSync(statePath, 'utf8'));
        if (cur.accountMode === 'custom-null') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { account: null, userId: null, requiresOpenaiAuth: false },
          });
        } else {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { account: null, userId: null, requiresOpenaiAuth: true },
          });
        }
      } else if (msg.method === 'model/list') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            data: [
              {
                id: 'gpt-5.4',
                model: 'gpt-5.4',
                displayName: 'GPT-5.4',
                description: 'Flagship',
                isDefault: true,
                defaultReasoningEffort: 'high',
                supportedReasoningEfforts: [
                  { reasoningEffort: 'low', description: 'Fast' },
                  { reasoningEffort: 'high', description: 'Deep' },
                  { reasoningEffort: 'xhigh', description: 'Max' },
                ],
              },
            ],
            nextCursor: null,
          },
        });
      } else if (msg.method === 'thread/start') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { thread: { id: 'prov_thr_1' } },
        });
      } else if (msg.method === 'thread/resume') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { thread: { id: msg.params.threadId } },
        });
      } else if (msg.method === 'turn/start') {
        const promptText = msg.params.input[0]?.text || '';
        const turnId = promptText === 'approval-flow' ? 'prov_turn_1' : 'prov_turn_' + boot + '_' + Date.now();
        send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } });
        send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: turnId } } });

        if (promptText === 'approval-flow') {
          send({
            jsonrpc: '2.0',
            method: 'item/reasoning/summaryTextDelta',
            params: { threadId: msg.params.threadId, turnId, itemId: 'rs_1', delta: 'Need permission' },
          });
          send({
            jsonrpc: '2.0',
            id: 9001,
            method: 'item/commandExecution/requestApproval',
            params: { threadId: msg.params.threadId, turnId, itemId: 'cmd_1', command: 'echo ok' },
          });
        } else if (promptText === 'crash-now') {
          setTimeout(() => {
            process.stderr.write('simulated crash\\n');
            process.exit(1);
          }, 20);
        } else if (promptText === 'steer-and-abort') {
          send({
            jsonrpc: '2.0',
            method: 'item/agentMessage/delta',
            params: { threadId: msg.params.threadId, turnId, itemId: 'm_sa', delta: 'working...' },
          });
        } else {
          send({
            jsonrpc: '2.0',
            method: 'item/agentMessage/delta',
            params: { threadId: msg.params.threadId, turnId, itemId: 'm_rec', delta: 'Recovered:' + promptText },
          });
          send({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: { threadId: msg.params.threadId, turn: { id: turnId, status: 'completed' } },
          });
        }
      } else if (msg.method === 'turn/steer') {
        send({ jsonrpc: '2.0', id: msg.id, result: { turnId: msg.params.expectedTurnId } });
      } else if (msg.method === 'turn/interrupt') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId: msg.params.threadId, turn: { id: msg.params.turnId, status: 'interrupted' } },
        });
      }
    });
  `;

  let adapter;
  try {
    const mockBin = writeExecutableWrapper(root, 'codex', mockScript);
    adapter = new CodexAppServerAdapter({ binPath: mockBin, env: { PATH: '' } });

    // 1. Custom provider: requiresOpenaiAuth: false & account: null MUST NOT need login
    const status1 = await adapter.getStatus();
    assert.equal(status1.available, true);
    assert.equal(status1.mode, 'app-server');
    assert.equal(status1.version, 'codex-cli 0.178.0');
    assert.equal(status1.codexHome, '/mock/.codex');
    assert.equal(status1.needsLogin, false);
    assert.equal(status1.supportsApprovals, true);
    assert.equal(status1.supportsSteer, true);

    // 2. Requires OpenAI auth & account: null -> needsLogin: true
    writeFileSync(stateFile, JSON.stringify({ bootCount: 1, accountMode: 'openai-null' }), 'utf8');
    const status2 = await adapter.getStatus();
    assert.equal(status2.needsLogin, true);

    // 3. listModels normalizes supportedReasoningEfforts to string[]
    const models = await adapter.listModels();
    assert.equal(models.length, 1);
    assert.deepEqual(models[0].supportedReasoningEfforts, ['low', 'high', 'xhigh']);

    // 4. Turn 1: approval round-trip
    const thread = {
      id: 'local_thr_1',
      providerThreadId: null,
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      permissionMode: 'supervised',
      cwd: root,
    };

    const events1 = [];
    let usage1 = null;
    let providerTurnId1 = null;
    const turn1Done = new Promise((resolve) => {
      adapter.startTurn({
        thread,
        turnId: 't_local_1',
        prompt: 'approval-flow',
        onProviderThreadId(id) {
          thread.providerThreadId = id;
        },
        onProviderTurnId(id) {
          providerTurnId1 = id;
        },
        onEvent(ev) {
          events1.push(ev);
        },
        onUsage(u) {
          usage1 = u;
        },
        async onApprovalRequest(req) {
          assert.equal(req.kind, 'command');
          const ok = await adapter.respondApproval(req.approvalId, 'allow');
          assert.equal(ok, true);
        },
        onDone(res) {
          resolve(res);
        },
      });
    });

    const res1 = await turn1Done;
    assert.deepEqual(res1, { status: 'completed' });
    assert.equal(thread.providerThreadId, 'prov_thr_1');
    assert.equal(providerTurnId1, 'prov_turn_1');
    assert.deepEqual(usage1, {
      inputTokens: 100,
      outputTokens: 30,
      cachedTokens: 20,
      isCumulative: true,
    });
    assert.equal(events1.some((e) => e.type === 'thinking_delta' && e.text === 'Need permission'), true);
    assert.equal(events1.some((e) => e.type === 'text_delta' && e.text === 'Approved:accept'), true);

    // 5. Turn 2: steer + abort on already loaded thread (no redundant thread/resume!)
    let activeTurnId2 = null;
    const turn2Done = new Promise((resolve) => {
      adapter.startTurn({
        thread,
        turnId: 't_local_2',
        prompt: 'steer-and-abort',
        onProviderTurnId(id) {
          activeTurnId2 = id;
        },
        async onEvent() {
          if (activeTurnId2) {
            await adapter.steerTurn({ thread, providerTurnId: activeTurnId2, text: 'focus!' });
            await adapter.abortTurn({ thread, providerTurnId: activeTurnId2 });
          }
        },
        onDone(res) {
          resolve(res);
        },
      });
    });
    const res2 = await turn2Done;
    assert.deepEqual(res2, { status: 'aborted' });

    // 6. Crash mid-turn -> self-healing marks failed, respawns, and calls thread/resume on next turn!
    const crashDone = new Promise((resolve) => {
      adapter.startTurn({
        thread,
        turnId: 't_local_3',
        prompt: 'crash-now',
        onDone(res) {
          resolve(res);
        },
      });
    });
    const crashRes = await crashDone;
    assert.equal(crashRes.status, 'failed');
    assert.match(crashRes.error, /simulated crash|exited with code 1/);

    const recoveredEvents = [];
    const recoveredDone = new Promise((resolve) => {
      adapter.startTurn({
        thread,
        turnId: 't_local_4',
        prompt: 'after-crash',
        onEvent(ev) {
          recoveredEvents.push(ev);
        },
        onDone(res) {
          resolve(res);
        },
      });
    });
    const recoveredRes = await recoveredDone;
    assert.deepEqual(recoveredRes, { status: 'completed' });
    assert.equal(
      recoveredEvents.some((e) => e.type === 'text_delta' && e.text === 'Recovered:after-crash'),
      true,
    );

    const logLines = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    // Verify boot #2 (respawned after crash) ran initialize + thread/resume (excludeTurns: true)
    const boot2Methods = logLines.filter((entry) => entry.boot === 2).map((e) => e.msg.method);
    assert.ok(boot2Methods.includes('initialize'));
    assert.ok(boot2Methods.includes('thread/resume'));
    const resumeCall = logLines.find(
      (entry) => entry.boot === 2 && entry.msg.method === 'thread/resume',
    );
    assert.equal(resumeCall.msg.params.excludeTurns, true);
    assert.equal(resumeCall.msg.params.threadId, 'prov_thr_1');

    // Boot #1 should NOT have called thread/resume since thread was already loaded after thread/start
    const boot1Resumes = logLines.filter(
      (entry) => entry.boot === 1 && entry.msg.method === 'thread/resume',
    );
    assert.equal(boot1Resumes.length, 0);

    await adapter.shutdown();
  } finally {
    await adapter?.shutdown().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('createCodexProvider auto-degrades to CodexExecAdapter when app-server fails while binary works', async () => {
  const root = makeTempDir();
  const argvLog = join(root, 'exec-argv.jsonl');

  const fallbackMockScript = `
    import { appendFileSync, readFileSync } from 'node:fs';

    const args = process.argv.slice(2);
    if (args.includes('--version')) {
      console.log('codex-cli 0.178.0');
      process.exit(0);
    }
    if (args[0] === 'app-server') {
      process.stderr.write("error: unrecognized subcommand 'app-server'\\n");
      process.exit(2);
    }
    if (args[0] === 'exec') {
      const stdinText = readFileSync(0, 'utf8');
      appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ args, stdinText }) + '\\n', 'utf8');
      const isResume = args[1] === 'resume';
      if (!isResume) {
        console.log(JSON.stringify({ type: 'thread.started', thread_id: 'exec_thr_1' }));
      }
      console.log(JSON.stringify({
        type: 'item.completed',
        item: { id: 'm1', type: 'agent_message', text: (isResume ? 'resumed:' : 'first:') + stdinText },
      }));
      console.log(JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 5 },
      }));
      process.exit(0);
    }
    process.exit(1);
  `;

  try {
    const mockBin = writeExecutableWrapper(root, 'codex', fallbackMockScript);
    const provider = createCodexProvider({ binPath: mockBin, env: { PATH: '' } });

    assert.equal(provider.id, 'codex');

    const status = await provider.getStatus();
    assert.equal(status.available, true);
    assert.equal(status.mode, 'exec-fallback');
    assert.equal(status.supportsApprovals, false);
    assert.equal(status.supportsSteer, false);
    assert.equal(provider.mode, 'exec-fallback');

    const models = await provider.listModels();
    assert.deepEqual(models, []);

    assert.equal(await provider.respondApproval('a1', 'allow'), false);
    await assert.rejects(
      () => provider.steerTurn({ thread: { id: 't1' }, text: 'hi' }),
      (err) => err.statusCode === 501,
    );

    const thread = {
      id: 'local_exec_1',
      providerThreadId: null,
      model: 'gpt-5.4',
      reasoningEffort: 'medium',
      permissionMode: 'workspace-write',
      cwd: root,
    };

    const firstEvents = [];
    let firstUsage = null;
    const firstDone = new Promise((resolve) => {
      provider.startTurn({
        thread,
        turnId: 'turn_e1',
        prompt: 'hello exec',
        onProviderThreadId(id) {
          thread.providerThreadId = id;
        },
        onEvent(ev) {
          firstEvents.push(ev);
        },
        onUsage(u) {
          firstUsage = u;
        },
        onDone(res) {
          resolve(res);
        },
      });
    });

    assert.deepEqual(await firstDone, { status: 'completed' });
    assert.equal(thread.providerThreadId, 'exec_thr_1');
    assert.deepEqual(firstUsage, { inputTokens: 10, outputTokens: 5, cachedTokens: 2 });
    assert.equal(
      firstEvents.some((e) => e.type === 'text_delta' && e.text === 'first:hello exec'),
      true,
    );

    // Resumed turn in exec mode
    const secondEvents = [];
    const secondDone = new Promise((resolve) => {
      provider.startTurn({
        thread,
        turnId: 'turn_e2',
        prompt: 'follow up',
        onEvent(ev) {
          secondEvents.push(ev);
        },
        onDone(res) {
          resolve(res);
        },
      });
    });
    assert.deepEqual(await secondDone, { status: 'completed' });
    assert.equal(
      secondEvents.some((e) => e.type === 'text_delta' && e.text === 'resumed:follow up'),
      true,
    );

    const invocations = readFileSync(argvLog, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(invocations.length, 2);
    assert.deepEqual(invocations[0].args, [
      'exec',
      '--json',
      '--color',
      'never',
      '--skip-git-repo-check',
      '-C',
      root,
      '-s',
      'workspace-write',
      '-m',
      'gpt-5.4',
      '-c',
      'model_reasoning_effort=medium',
      '-',
    ]);
    assert.deepEqual(invocations[1].args, [
      'exec',
      'resume',
      '--json',
      '--skip-git-repo-check',
      '-m',
      'gpt-5.4',
      '-c',
      'model_reasoning_effort=medium',
      'exec_thr_1',
      '-',
    ]);

    await provider.shutdown();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('createCodexProvider reports unavailable when binary is missing', async () => {
  const root = makeTempDir();
  try {
    const provider = createCodexProvider({ env: { HOME: root, PATH: '' } });
    const status = await provider.getStatus();
    assert.equal(status.available, false);
    assert.equal(status.mode, 'unavailable');
    assert.equal(status.binPath, null);
    assert.deepEqual(await provider.listModels(), []);
    await provider.shutdown();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CodexExecAdapter supports abortTurn and reports non-zero exit failures', async () => {
  const root = makeTempDir();
  const script = `
    import { readFileSync } from 'node:fs';
    const prompt = readFileSync(0, 'utf8');
    if (prompt === 'hang') {
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'exec_hang_1' }));
      setInterval(() => {}, 1000);
    } else {
      process.stderr.write('fatal exec error\\n');
      process.exit(3);
    }
  `;
  let adapter;
  try {
    const mockBin = writeExecutableWrapper(root, 'codex', script);
    adapter = new CodexExecAdapter({ binPath: mockBin, env: { PATH: '' } });

    const threadHang = {
      id: 'exec_abort_1',
      providerThreadId: null,
      model: 'default',
      reasoningEffort: '',
      permissionMode: 'read-only',
      cwd: root,
    };

    const abortedPromise = new Promise((resolve) => {
      adapter.startTurn({
        thread: threadHang,
        turnId: 't_abort',
        prompt: 'hang',
        onProviderThreadId() {
          adapter.abortTurn({ thread: threadHang });
        },
        onDone(res) {
          resolve(res);
        },
      });
    });
    assert.deepEqual(await abortedPromise, { status: 'aborted' });

    const threadFail = {
      id: 'exec_fail_1',
      providerThreadId: null,
      model: 'default',
      reasoningEffort: '',
      permissionMode: 'full-access',
      cwd: root,
    };
    const errors = [];
    const failedPromise = new Promise((resolve) => {
      adapter.startTurn({
        thread: threadFail,
        turnId: 't_fail',
        prompt: 'boom',
        onError(err) {
          errors.push(err);
        },
        onDone(res) {
          resolve(res);
        },
      });
    });
    const failedRes = await failedPromise;
    assert.equal(failedRes.status, 'failed');
    assert.match(failedRes.error, /fatal exec error/);
    assert.equal(errors.length, 1);

    await adapter.shutdown();
  } finally {
    await adapter?.shutdown().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('createCodexProvider handles concurrent bootstrap calls and app-server permissions deny + pagination', async () => {
  const root = makeTempDir();
  const script = `
    import readline from 'node:readline';
    if (process.argv.includes('--version')) {
      console.log('codex-cli 0.178.0');
      process.exit(0);
    }
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id === 7001 && !msg.method) {
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId: 'pt_1',
            turnId: 'tu_1',
            item: {
              id: 'm_perm',
              type: 'agentMessage',
              text: 'DeniedPerms:' + JSON.stringify(msg.result),
            },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId: 'pt_1', turn: { id: 'tu_1', status: 'completed' } },
        });
        return;
      }
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-deck/0.178.0', codexHome: '/mock' } });
      } else if (msg.method === 'account/read') {
        send({ jsonrpc: '2.0', id: msg.id, result: { account: { email: 'u@example.com' }, requiresOpenaiAuth: true } });
      } else if (msg.method === 'model/list') {
        if (!msg.params.cursor) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              data: [{ id: 'm1', model: 'm1', supportedReasoningEfforts: ['low', 'medium'] }],
              nextCursor: 'page2',
            },
          });
        } else {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              data: [{ id: 'm2', model: 'm2', supportedReasoningEfforts: [{ reasoningEffort: 'ultra' }] }],
              nextCursor: null,
            },
          });
        }
      } else if (msg.method === 'thread/start') {
        send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'pt_1' } } });
      } else if (msg.method === 'turn/start') {
        send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'tu_1', status: 'inProgress' } } });
        send({
          jsonrpc: '2.0',
          id: 7001,
          method: 'item/permissions/requestApproval',
          params: {
            threadId: 'pt_1',
            turnId: 'tu_1',
            itemId: 'i_perm',
            permissions: { network: { enabled: true } },
          },
        });
      }
    });
  `;

  let provider;
  try {
    const mockBin = writeExecutableWrapper(root, 'codex', script);
    provider = createCodexProvider({ binPath: mockBin, env: { PATH: '' } });

    const [status, models] = await Promise.all([provider.getStatus(), provider.listModels()]);
    assert.equal(status.available, true);
    assert.equal(status.mode, 'app-server');
    assert.equal(status.needsLogin, false);
    assert.deepEqual(
      models.map((m) => m.id),
      ['m1', 'm2'],
    );
    assert.deepEqual(models[1].supportedReasoningEfforts, ['ultra']);
    assert.equal(await provider.respondApproval('nonexistent', 'allow'), false);

    const events = [];
    const done = new Promise((resolve) => {
      provider.startTurn({
        thread: {
          id: 'l_1',
          providerThreadId: null,
          model: 'default',
          reasoningEffort: '',
          permissionMode: 'supervised',
          cwd: root,
        },
        turnId: 'lt_1',
        prompt: 'test',
        onEvent(ev) {
          events.push(ev);
        },
        async onApprovalRequest(req) {
          assert.equal(req.kind, 'network');
          const ok = await provider.respondApproval(req.approvalId, 'deny');
          assert.equal(ok, true);
        },
        onDone(res) {
          resolve(res);
        },
      });
    });

    assert.deepEqual(await done, { status: 'completed' });
    assert.equal(
      events.some(
        (e) =>
          e.type === 'text_delta' &&
          e.text === 'DeniedPerms:{"permissions":{},"scope":"turn"}',
      ),
      true,
    );
    await provider.shutdown();
  } finally {
    await provider?.shutdown().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('codex-app-server: requestUserInput, elicitation, and agentMessage questions normalization', () => {
  const req = normalizeAppServerRequest({
    id: 77,
    method: 'item/tool/requestUserInput',
    params: {
      threadId: 'th_q1',
      turnId: 'tu_q1',
      itemId: 'it_q1',
      isBlocking: true,
      autoResolutionMs: null,
      questions: [
        {
          id: 'q_framework',
          header: '框架选择',
          question: '你想使用哪个框架？',
          isOther: true,
          isSecret: false,
          options: [
            { label: 'React', description: '生态丰富' },
            { label: 'Vue', description: '上手轻量' },
          ],
        },
        {
          id: 'q_token',
          header: 'API Key',
          question: '请输入密钥',
          isOther: false,
          isSecret: true,
          options: null,
        },
      ],
    },
  });

  assert.ok(req);
  assert.equal(req.kind, 'user_input');
  assert.equal(req.approvalId, '77');
  assert.equal(req.detail.questions.length, 2);
  assert.deepEqual(
    req.respondPayload('allow', {
      answers: { q_framework: ['React'], q_token: 'secret-123' },
    }),
    {
      answers: {
        q_framework: { answers: ['React'] },
        q_token: { answers: ['secret-123'] },
      },
    },
  );
  assert.deepEqual(req.respondPayload('deny'), { answers: {} });

  const elic = normalizeAppServerRequest({
    id: 88,
    method: 'mcpServer/elicitation/request',
    params: {
      threadId: 'th_q1',
      turnId: 'tu_q1',
      serverName: 'github',
      mode: 'form',
      message: '请填写仓库名',
      requestedSchema: {
        type: 'object',
        properties: { repo: { type: 'string', title: 'Repo' } },
        required: ['repo'],
      },
    },
  });
  assert.ok(elic);
  assert.equal(elic.kind, 'elicitation');
  assert.deepEqual(elic.respondPayload('allow', { content: { repo: 'codex-deck' } }), {
    action: 'accept',
    content: { repo: 'codex-deck' },
    _meta: null,
  });
  assert.deepEqual(elic.respondPayload('deny'), {
    action: 'decline',
    content: null,
    _meta: null,
  });

  const normMsg = normalizeAppServerNotification({
    method: 'item/completed',
    params: {
      threadId: 'th_q1',
      item: {
        type: 'agentMessage',
        id: 'am_1',
        text: '你希望继续哪种方案？',
        questions: [{ title: '下一步', options: ['方案 A', '方案 B'] }],
      },
    },
  });
  assert.equal(normMsg.events.some((e) => e.type === 'agent_questions'), true);
  const aq = normMsg.events.find((e) => e.type === 'agent_questions');
  assert.deepEqual(aq.questions, [{ title: '下一步', options: ['方案 A', '方案 B'] }]);
});

test('codex-app-server: _buildTurnInput maps localImage and mention attachments cleanly', () => {
  const adapter = new CodexAppServerAdapter({ binPath: '/fake/codex' });
  const input = adapter._buildTurnInput({
    prompt: '看看这个图和配置',
    attachments: [
      { path: '/tmp/shot.png', name: 'shot.png', isImage: true },
      { path: '/tmp/config.toml', name: 'config.toml', isImage: false },
    ],
  });
  assert.equal(input[0].type, 'localImage');
  assert.equal(input[0].path, '/tmp/shot.png');
  assert.equal(input[1].type, 'mention');
  assert.equal(input[1].name, 'config.toml');
  assert.equal(input[1].path, '/tmp/config.toml');
  assert.equal(input[2].type, 'text');
  assert.match(input[2].text, /看看这个图和配置/);
  assert.match(input[2].text, /config\.toml: \/tmp\/config\.toml/);
});

test('codex-app-server: normalizeModelRecord preserves reasoningEffortOptions, serviceTiers, and metadata', () => {
  const model = normalizeModelRecord({
    id: 'gpt-6.3-astra',
    model: 'gpt-6.3-astra',
    displayName: 'GPT 6.3 Astra',
    description: 'Frontier model',
    isDefault: true,
    defaultReasoningEffort: 'high',
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'Fastest' },
      { reasoningEffort: 'high', description: 'Deep reasoning' },
      'xhigh',
    ],
    serviceTiers: [
      { id: 'default', name: 'Standard', description: 'Normal speed' },
      { id: 'priority', name: 'Priority', description: 'Low latency' },
    ],
    defaultServiceTier: 'default',
    additionalSpeedTiers: ['fast'],
    multiAgentVersion: 'v2',
  });

  assert.deepEqual(model.supportedReasoningEfforts, ['low', 'high', 'xhigh']);
  assert.deepEqual(model.reasoningEffortOptions, [
    { effort: 'low', description: 'Fastest' },
    { effort: 'high', description: 'Deep reasoning' },
    { effort: 'xhigh', description: '' },
  ]);
  assert.deepEqual(model.serviceTiers, [
    { id: 'default', name: 'Standard', description: 'Normal speed' },
    { id: 'priority', name: 'Priority', description: 'Low latency' },
  ]);
  assert.equal(model.defaultServiceTier, 'default');
  assert.deepEqual(model.additionalSpeedTiers, ['fast']);
  assert.equal(model.multiAgentVersion, 'v2');
});

test('codex-app-server: readCliSettings, setExperimentalFeature, serviceTier/approvalsReviewer, and native Goals RPCs', async () => {
  const root = makeTempDir();
  const script = `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin });
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
    const recorded = [];
    let currentGoal = null;

    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method) recorded.push({ method: msg.method, params: msg.params });

      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-deck/0.179.0', codexHome: '/mock' } });
      } else if (msg.method === 'config/read') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            config: {
              model: 'gpt-6.3-astra',
              model_provider: 'openai',
              model_reasoning_effort: 'high',
              model_reasoning_summary: 'auto',
              service_tier: 'priority',
              approval_policy: 'on-request',
              approvals_reviewer: 'auto_review',
              sandbox_mode: 'workspace-write',
              web_search: 'cached',
              plan_mode_reasoning_effort: 'xhigh',
              features: { goals: true, fast_mode: false, ignored_non_bool: 'yes' },
              api_key: 'sk-should-not-leak',
              instructions: 'huge secret prompt',
            },
          },
        });
      } else if (msg.method === 'permissionProfile/list') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            data: [
              { id: 'default', description: 'Standard profile', allowed: true },
              { id: 'strict', description: null, allowed: false },
            ],
          },
        });
      } else if (msg.method === 'experimentalFeature/list') {
        if (!msg.params.cursor) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              data: [{ name: 'goals', stage: 'beta', enabled: true, displayName: 'Goals', description: 'Persistent goals' }],
              nextCursor: 'p2',
            },
          });
        } else {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              data: [{ name: 'guardian', stage: 'experimental', enabled: false, displayName: 'Guardian' }],
              nextCursor: null,
            },
          });
        }
      } else if (msg.method === 'config/value/write') {
        send({ jsonrpc: '2.0', id: msg.id, result: { status: 'ok' } });
      } else if (msg.method === 'experimentalFeature/enablement/set') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'thread/start') {
        send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'pt_goal_1' } } });
      } else if (msg.method === 'thread/resume') {
        send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params.threadId } } });
      } else if (msg.method === 'turn/start') {
        send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'tu_goal_1', status: 'inProgress' } } });
        send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId: msg.params.threadId,
            item: { type: 'agentMessage', id: 'm1', text: JSON.stringify(recorded) },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId: msg.params.threadId, turn: { id: 'tu_goal_1', status: 'completed' } },
        });
      } else if (msg.method === 'thread/goal/set') {
        if (msg.params.origin !== 'user') {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'origin must be user' } });
          return;
        }
        currentGoal = {
          objective: msg.params.objective,
          status: msg.params.status || 'active',
          tokenBudget: msg.params.tokenBudget ?? null,
        };
        send({ jsonrpc: '2.0', id: msg.id, result: { goal: currentGoal } });
        send({
          jsonrpc: '2.0',
          method: 'thread/goal/updated',
          params: { threadId: msg.params.threadId, turnId: null, goal: currentGoal },
        });
      } else if (msg.method === 'thread/goal/get') {
        send({ jsonrpc: '2.0', id: msg.id, result: { goal: currentGoal } });
      } else if (msg.method === 'thread/goal/clear') {
        if (msg.params.origin !== 'user') {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'origin must be user' } });
          return;
        }
        currentGoal = null;
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        send({
          jsonrpc: '2.0',
          method: 'thread/goal/cleared',
          params: { threadId: msg.params.threadId },
        });
      }
    });
  `;

  let provider;
  try {
    const mockBin = writeExecutableWrapper(root, 'codex', script);
    provider = createCodexProvider({ binPath: mockBin, env: { PATH: '' } });

    const notifications = [];
    provider.setGlobalNotificationHandler((msg) => notifications.push(msg));

    const settings = await provider.readCliSettings();
    assert.deepEqual(settings.config, {
      model: 'gpt-6.3-astra',
      modelProvider: 'openai',
      modelReasoningEffort: 'high',
      modelReasoningSummary: 'auto',
      serviceTier: 'priority',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandboxMode: 'workspace-write',
      webSearch: 'cached',
      planModeReasoningEffort: 'xhigh',
      features: { goals: true, fast_mode: false },
    });
    assert.equal('api_key' in settings.config, false);
    assert.equal('instructions' in settings.config, false);
    assert.equal(settings.permissionProfiles.length, 2);
    assert.equal(settings.permissionProfiles[0].id, 'default');
    assert.equal(settings.permissionProfiles[0].allowed, true);
    assert.equal(settings.experimentalFeatures.length, 2);
    assert.deepEqual(settings.experimentalFeatures.map((f) => f.name), ['goals', 'guardian']);

    // Reject unsafe feature names so keyPath can only ever target features.<valid_name>
    for (const badName of ['../model', 'foo bar', '', '   ', '.hidden', 'trailing.', 'a..b']) {
      await assert.rejects(
        () => provider.setExperimentalFeature(badName, true),
        (err) => err?.code === 'INVALID_FEATURE_NAME' && err?.statusCode === 400
      );
    }

    const featRes = await provider.setExperimentalFeature('guardian', true);
    assert.deepEqual(featRes, { ok: true, name: 'guardian', enabled: true });
    const featOffRes = await provider.setExperimentalFeature('goals', false);
    assert.deepEqual(featOffRes, { ok: true, name: 'goals', enabled: false });

    // Goals on unloaded thread auto-resumes before calling thread/goal/set
    const setGoalRes = await provider.setThreadGoal({
      providerThreadId: 'pt_unloaded',
      cwd: root,
      objective: 'Keep all tests green',
      status: 'active',
      tokenBudget: 50000,
    });
    assert.deepEqual(setGoalRes, {
      objective: 'Keep all tests green',
      status: 'active',
      tokenBudget: 50000,
    });

    const getGoalRes = await provider.getThreadGoal({ providerThreadId: 'pt_unloaded', cwd: root });
    assert.deepEqual(getGoalRes, setGoalRes);

    const clearRes = await provider.clearThreadGoal({ providerThreadId: 'pt_unloaded', cwd: root });
    assert.deepEqual(clearRes, { ok: true });

    for (let i = 0; i < 20 && notifications.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(notifications.length, 2);
    assert.equal(notifications[0].method, 'thread/goal/updated');
    assert.equal(notifications[0].params.threadId, 'pt_unloaded');
    assert.equal(notifications[1].method, 'thread/goal/cleared');
    assert.equal(notifications[1].params.threadId, 'pt_unloaded');

    // ensureProviderThread + startTurn forward serviceTier & approvalsReviewer
    const ensured = await provider.ensureProviderThread({
      cwd: root,
      model: 'gpt-6.3-astra',
      permissionMode: 'workspace-write',
      serviceTier: 'priority',
      approvalsReviewer: 'auto_review',
    });
    assert.equal(ensured.providerThreadId, 'pt_goal_1');

    const events = [];
    const done = new Promise((resolve) => {
      provider.startTurn({
        thread: {
          id: 'l_goal_1',
          providerThreadId: ensured.providerThreadId,
          model: 'gpt-6.3-astra',
          reasoningEffort: 'high',
          permissionMode: 'workspace-write',
          serviceTier: 'priority',
          approvalsReviewer: 'auto_review',
          cwd: root,
        },
        turnId: 'lt_goal_1',
        prompt: 'check',
        onEvent: (ev) => events.push(ev),
        onDone: (res) => resolve(res),
      });
    });
    assert.deepEqual(await done, { status: 'completed' });
    const trace = JSON.parse(events.find((e) => e.type === 'text_delta').text);
    const threadStartCall = trace.find((c) => c.method === 'thread/start');
    const turnStartCall = trace.find((c) => c.method === 'turn/start');
    const resumeCall = trace.find((c) => c.method === 'thread/resume' && c.params.threadId === 'pt_unloaded');
    const featCall = trace.find((c) => c.method === 'experimentalFeature/enablement/set');
    const configWriteCalls = trace.filter((c) => c.method === 'config/value/write');
    assert.ok(resumeCall);
    assert.deepEqual(configWriteCalls.map((c) => c.params), [
      { keyPath: 'features.guardian', value: true, mergeStrategy: 'replace' },
      { keyPath: 'features.goals', value: false, mergeStrategy: 'replace' },
    ]);
    assert.deepEqual(featCall.params, { enablement: { guardian: true } });
    assert.equal(threadStartCall.params.serviceTier, 'priority');
    assert.equal(threadStartCall.params.approvalsReviewer, 'auto_review');
    assert.equal(turnStartCall.params.serviceTier, 'priority');
    assert.equal(turnStartCall.params.approvalsReviewer, 'auto_review');

    await provider.shutdown();
  } finally {
    await provider?.shutdown().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('codex-app-server: readCliSettings degrades gracefully when unsupported RPCs fail', async () => {
  const root = makeTempDir();
  const script = `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin });
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'old-codex/0.120.0', codexHome: '/mock' } });
      } else if (msg.method === 'config/read') {
        send({ jsonrpc: '2.0', id: msg.id, result: { config: { model: 'gpt-5', sandbox_mode: 'read-only' } } });
      } else if (msg.method === 'permissionProfile/list' || msg.method === 'experimentalFeature/list') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
      }
    });
  `;
  let provider;
  try {
    const mockBin = writeExecutableWrapper(root, 'codex', script);
    provider = createCodexProvider({ binPath: mockBin, env: { PATH: '' } });
    const settings = await provider.readCliSettings();
    assert.equal(settings.config.model, 'gpt-5');
    assert.equal(settings.config.sandboxMode, 'read-only');
    assert.deepEqual(settings.permissionProfiles, []);
    assert.deepEqual(settings.experimentalFeatures, []);
    await provider.shutdown();
  } finally {
    await provider?.shutdown().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('model-catalog-sync: parseModelCatalogPathFromToml parses top-level paths and ignores comments/sections', () => {
  const codexHome = '/home/test/.codex';
  const home = homedir();

  assert.equal(
    parseModelCatalogPathFromToml(
      [
        '# model_catalog_json = "/ignored/comment.json"',
        'model = "dbcc/gpt-6.3-astra"',
        'model_catalog_json = "~/.codex/models.json" # inline comment',
        '[profiles.alt]',
        'model_catalog_json = "/ignored/section.json"',
      ].join('\n'),
      codexHome,
    ),
    resolve(home, '.codex/models.json'),
  );

  assert.equal(
    parseModelCatalogPathFromToml("model_catalog_json = 'custom/models.json'\n", codexHome),
    resolve(codexHome, 'custom/models.json'),
  );

  assert.equal(
    parseModelCatalogPathFromToml(
      '[model_providers.dbcc]\nmodel_catalog_json = "/ignored.json"\n',
      codexHome,
    ),
    null,
  );

  assert.equal(
    parseModelCatalogPathFromToml('model = "gpt-6.3-astra"\n', codexHome),
    null,
  );
});

test('model-catalog-sync: resolveBaseModelSlug strips provider prefix cleanly', () => {
  assert.equal(resolveBaseModelSlug('dbcc/gpt-6.3-astra'), 'gpt-6.3-astra');
  assert.equal(resolveBaseModelSlug('ekti/gpt-6.2-sol'), 'gpt-6.2-sol');
  assert.equal(resolveBaseModelSlug('org/proxy/gpt-6.3-astra'), 'gpt-6.3-astra');
  assert.equal(resolveBaseModelSlug('gpt-6.3-astra'), 'gpt-6.3-astra');
});

test('model-catalog-sync: mergeModelCatalogWithBuiltin inherits persistent efforts and metadata without clobbering user fields', () => {
  const userCatalog = {
    schema_version: 2,
    models: [
      {
        slug: 'dbcc/gpt-6.3-astra',
        display_name: 'Custom Astra',
        description: 'My custom proxy model',
        context_window: 400000,
        multi_agent_version: 'v1',
        default_reasoning_level: 'high',
        priority: 1,
        base_instructions: 'Keep my instructions',
        experimental_supported_tools: ['custom_tool'],
        supported_reasoning_levels: [
          { effort: 'low', description: 'user low' },
          { effort: 'medium', description: 'user med' },
          { effort: 'custom_x', description: 'custom effort' },
        ],
        model_messages: {
          instructions_template: 'keep me',
        },
        service_tiers: [
          { id: 'flex', name: 'My Flex', description: 'custom flex override' },
          { id: 'my_tier', name: 'My Tier', description: 'custom only' },
        ],
        additional_speed_tiers: ['turbo', 'custom_speed'],
      },
      {
        slug: 'dbcc/gpt-6.2-sol',
        display_name: 'Custom Sol',
        context_window: 256000,
        multi_agent_version: 'v1',
        supported_reasoning_levels: [
          { effort: 'low', description: 'low' },
          { effort: 'medium', description: 'med' },
        ],
      },
      {
        slug: 'local/my-only-model',
        display_name: 'Local Only',
        context_window: 64000,
        supported_reasoning_levels: [{ effort: 'medium', description: 'med' }],
      },
    ],
  };

  const builtinCatalog = {
    models: [
      {
        slug: 'gpt-6.3-astra',
        display_name: 'Built-in Astra',
        context_window: 200000,
        multi_agent_version: 'v2',
        supported_reasoning_levels: [
          { effort: 'low', description: 'builtin low' },
          { effort: 'medium', description: 'builtin med' },
          { effort: 'high', description: 'builtin high' },
          { effort: 'persistent', description: 'builtin persistent' },
        ],
        model_messages: {
          instructions_template: 'must NOT overwrite',
          persistent_turn_budget: 24,
          persistent_instructions: 'Stay persistent until done.',
        },
        service_tiers: [
          { id: 'flex', name: 'Builtin Flex', description: 'builtin flex' },
          { id: 'priority', name: 'Priority', description: 'builtin priority' },
        ],
        additional_speed_tiers: ['standard', 'turbo'],
      },
      {
        slug: 'gpt-6.2-sol',
        display_name: 'Built-in Sol',
        supported_reasoning_levels: [
          { effort: 'low', description: 'low' },
          { effort: 'medium', description: 'med' },
          { effort: 'high', description: 'high' },
          { effort: 'ultra', description: 'ultra' },
        ],
      },
    ],
  };

  const result = mergeModelCatalogWithBuiltin(userCatalog, builtinCatalog);
  assert.equal(result.catalog.schema_version, 2);
  assert.equal(result.mergedCount, 2);

  const astra = result.catalog.models.find((m) => m.slug === 'dbcc/gpt-6.3-astra');
  assert.equal(astra.display_name, 'Custom Astra');
  assert.equal(astra.description, 'My custom proxy model');
  assert.equal(astra.context_window, 400000);
  assert.equal(astra.multi_agent_version, 'v1');
  assert.equal(astra.default_reasoning_level, 'high');
  assert.equal(astra.priority, 1);
  assert.equal(astra.base_instructions, 'Keep my instructions');
  assert.deepEqual(astra.experimental_supported_tools, ['custom_tool']);
  assert.deepEqual(
    astra.supported_reasoning_levels.map((e) => e.effort),
    ['low', 'medium', 'high', 'persistent', 'custom_x'],
  );
  assert.equal(astra.model_messages.instructions_template, 'keep me');
  assert.equal(astra.model_messages.persistent_turn_budget, 24);
  assert.equal(astra.model_messages.persistent_instructions, 'Stay persistent until done.');
  assert.deepEqual(astra.service_tiers, [
    { id: 'flex', name: 'My Flex', description: 'custom flex override' },
    { id: 'priority', name: 'Priority', description: 'builtin priority' },
    { id: 'my_tier', name: 'My Tier', description: 'custom only' },
  ]);
  assert.deepEqual(astra.additional_speed_tiers, ['standard', 'turbo', 'custom_speed']);

  const sol = result.catalog.models.find((m) => m.slug === 'dbcc/gpt-6.2-sol');
  assert.deepEqual(
    sol.supported_reasoning_levels.map((e) => e.effort),
    ['low', 'medium', 'high', 'ultra'],
  );
  assert.ok(!sol.supported_reasoning_levels.some((e) => e.effort === 'persistent'));

  const localOnly = result.catalog.models.find((m) => m.slug === 'local/my-only-model');
  assert.equal(localOnly.display_name, 'Local Only');
  assert.deepEqual(localOnly.supported_reasoning_levels, [{ effort: 'medium', description: 'med' }]);

  assert.ok(result.addedEfforts.some((e) => e.slug === 'dbcc/gpt-6.3-astra' && e.effort === 'persistent'));
  assert.ok(!result.addedEfforts.some((e) => e.slug === 'dbcc/gpt-6.2-sol' && e.effort === 'persistent'));

  // Plain array shape is preserved.
  const arrayResult = mergeModelCatalogWithBuiltin(userCatalog.models, builtinCatalog.models);
  assert.ok(Array.isArray(arrayResult.catalog));
  assert.equal(arrayResult.mergedCount, 2);
});

test('model-catalog-sync: overlay is passed to codex app-server without touching user files, and side chat falls back from persistent', async () => {
  const root = makeTempDir();
  const codexHome = join(root, 'codex-home');
  const dataDir = join(root, 'data-dir');
  const argvLog = join(root, 'argv.jsonl');
  const rpcLog = join(root, 'rpc.jsonl');
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const userModelsPath = join(codexHome, 'models.json');
  const configPath = join(codexHome, 'config.toml');
  const userModelsContent = JSON.stringify({
    models: [
      {
        slug: 'dbcc/gpt-6.3-astra',
        display_name: 'Custom Astra',
        context_window: 400000,
        multi_agent_version: 'v1',
        supported_reasoning_levels: [{ effort: 'medium', description: 'med' }],
      },
    ],
  }, null, 2);
  const configContent = `model_catalog_json = ${JSON.stringify(userModelsPath)}\n`;
  writeFileSync(userModelsPath, userModelsContent, 'utf8');
  writeFileSync(configPath, configContent, 'utf8');

  const script = `
    import { appendFileSync, readdirSync } from 'node:fs';
    import readline from 'node:readline';

    const args = process.argv.slice(2);
    appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ args, codexHome: process.env.CODEX_HOME }) + '\\n');

    if (args[0] === 'debug' && args[1] === 'models') {
      const files = readdirSync(process.env.CODEX_HOME);
      if (files.length !== 0) {
        process.stderr.write('probe dir was not empty: ' + files.join(','));
        process.exit(1);
      }
      process.stdout.write(JSON.stringify({
        models: [
          {
            slug: 'gpt-6.3-astra',
            supported_reasoning_levels: [
              { effort: 'medium', description: 'med' },
              { effort: 'persistent', description: 'persistent' },
            ],
            model_messages: {
              persistent_turn_budget: 12,
              persistent_instructions: 'keep going',
            },
          },
        ],
      }));
      process.exit(0);
    }

    const rl = readline.createInterface({ input: process.stdin });
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify(msg) + '\\n');
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock-codex/0.179.0', codexHome: process.env.CODEX_HOME } });
      } else if (msg.method === 'thread/start') {
        send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'side_thr_1' } } });
      } else if (msg.method === 'turn/start') {
        send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'side_turn_1' } } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: 'side_turn_1', status: 'completed' } } });
      }
    });
  `;

  let adapter;
  try {
    const mockBin = writeExecutableWrapper(root, 'codex', script);
    const env = { PATH: '', CODEX_HOME: codexHome };

    const overlay = await prepareRuntimeModelCatalogOverlay({ binPath: mockBin, env, dataDir });
    assert.ok(overlay);
    assert.equal(overlay.mergedCount, 1);
    assert.equal(overlay.overlayPath, join(dataDir, 'runtime-models.json'));
    assert.ok(existsSync(overlay.overlayPath));
    // User files remain untouched.
    assert.equal(readFileSync(userModelsPath, 'utf8'), userModelsContent);
    assert.equal(readFileSync(configPath, 'utf8'), configContent);

    const written = JSON.parse(readFileSync(overlay.overlayPath, 'utf8'));
    assert.deepEqual(
      written.models[0].supported_reasoning_levels.map((e) => e.effort),
      ['medium', 'persistent'],
    );
    assert.equal(written.models[0].model_messages.persistent_turn_budget, 12);

    adapter = new CodexAppServerAdapter({ binPath: mockBin, env, dataDir });
    let turnDone;
    const donePromise = new Promise((resolveDone) => { turnDone = resolveDone; });
    await adapter.startSideTurn({
      cwd: root,
      model: 'dbcc/gpt-6.3-astra',
      reasoningEffort: 'persistent',
      prompt: 'Quick side question',
      onDone: (res) => turnDone(res),
      onError: (err) => turnDone({ status: 'failed', error: err.message }),
    });
    const result = await donePromise;
    assert.equal(result.status, 'completed');

    const argvEntries = readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const appServerEntry = argvEntries.find((e) => e.args.includes('app-server'));
    assert.ok(appServerEntry);
    assert.deepEqual(appServerEntry.args, [
      '-c',
      `model_catalog_json=${JSON.stringify(overlay.overlayPath)}`,
      'app-server',
      '--listen',
      'stdio://',
    ]);

    const rpcEntries = readFileSync(rpcLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const turnStart = rpcEntries.find((e) => e.method === 'turn/start');
    assert.ok(turnStart);
    assert.equal(turnStart.params.effort, 'medium');

    // Also verify updated model and non-persistent effort pass through on existing side chat turns.
    let turnDone2;
    const donePromise2 = new Promise((resolveDone) => { turnDone2 = resolveDone; });
    await adapter.startSideTurn({
      sideProviderThreadId: 'side_thr_1',
      cwd: root,
      model: 'dbcc/gpt-6.3-pro',
      reasoningEffort: 'high',
      prompt: 'Follow-up side question',
      onDone: (res) => turnDone2(res),
      onError: (err) => turnDone2({ status: 'failed', error: err.message }),
    });
    await donePromise2;
    const rpcEntries2 = readFileSync(rpcLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const turnStarts = rpcEntries2.filter((e) => e.method === 'turn/start');
    assert.equal(turnStarts[1].params.model, 'dbcc/gpt-6.3-pro');
    assert.equal(turnStarts[1].params.effort, 'high');
  } finally {
    await adapter?.shutdown().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});
