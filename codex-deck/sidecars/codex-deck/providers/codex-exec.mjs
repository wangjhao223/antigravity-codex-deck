import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { buildCodexEnv, probeCodexVersion } from './codex-env.mjs';
import {
  createEvent,
  formatCommand,
  mapFileChangeKind,
  mapPermissionMode,
  normalizeTokenUsage,
} from './interface.mjs';

function extractExecItemText(item) {
  if (!item || typeof item !== 'object') {
    return '';
  }
  if (typeof item.text === 'string') {
    return item.text;
  }
  if (Array.isArray(item.content)) {
    return item.content
      .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
      .join('');
  }
  if (Array.isArray(item.summary)) {
    return item.summary
      .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
      .join('\n');
  }
  return '';
}

function formatStartedExecToolStatus(item) {
  const type = item?.type;
  switch (type) {
    case 'mcp_tool_call':
    case 'mcpToolCall': {
      const target = [item.server, item.tool].filter(Boolean).join('/');
      return target ? `MCP tool: ${target}` : 'MCP tool call started';
    }
    case 'web_search':
    case 'webSearch':
      return item.query ? `Web search: ${item.query}` : 'Web search started';
    case 'file_change':
    case 'fileChange':
      return 'Applying file changes...';
    case 'collab_tool_call':
    case 'collabAgentToolCall':
      return item.tool ? `Subagent tool: ${item.tool}` : 'Subagent tool started';
    case 'todo_list':
    case 'plan':
      return 'Updating plan...';
    default:
      return null;
  }
}

/**
 * Parse a single stdout NDJSON line from `codex exec --json` / `codex exec resume --json`.
 * @param {string} line
 */
export function parseExecJsonLine(line) {
  if (typeof line !== 'string') {
    return { events: [] };
  }
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) {
    return { events: [] };
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { events: [] };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { events: [] };
  }

  const event = !parsed.type && parsed.msg && typeof parsed.msg === 'object' ? parsed.msg : parsed;
  const type = event.type;
  const events = [];

  if (!type || typeof type !== 'string') {
    return { events };
  }

  switch (type) {
    case 'thread.started':
    case 'session_configured': {
      const providerThreadId =
        event.thread_id || event.threadId || event.session_id || event.sessionId || event.thread?.id;
      return providerThreadId ? { events, providerThreadId } : { events };
    }

    case 'turn.started':
      return { events };

    case 'item.started': {
      const item = event.item;
      if (!item || typeof item !== 'object') {
        return { events };
      }
      if (item.type === 'command_execution' || item.type === 'commandExecution') {
        const callId = item.call_id || item.callId || item.id || randomUUID();
        const command = formatCommand(item.command ?? item.cmd);
        const payload = { callId, command };
        if (item.cwd) {
          payload.cwd = item.cwd;
        }
        events.push(createEvent('command_start', payload));
      } else {
        const statusMsg = formatStartedExecToolStatus(item);
        if (statusMsg) {
          events.push(createEvent('status', { message: statusMsg }));
        }
      }
      return { events };
    }

    case 'item.updated': {
      const item = event.item;
      if (!item || typeof item !== 'object') {
        return { events };
      }
      const delta = event.delta ?? item.delta;
      if (typeof delta === 'string' && delta.length > 0) {
        if (item.type === 'reasoning') {
          events.push(createEvent('thinking_delta', { text: delta }));
        } else if (item.type === 'command_execution' || item.type === 'commandExecution') {
          const callId = item.call_id || item.callId || item.id || '';
          events.push(createEvent('command_output', { callId, chunk: delta }));
        } else if (item.type === 'agent_message' || item.type === 'agentMessage') {
          events.push(createEvent('text_delta', { text: delta }));
        }
      } else if (item.type === 'todo_list' || item.type === 'plan') {
        events.push(createEvent('status', { message: 'Updating plan...' }));
      }
      return { events };
    }

    case 'item.completed': {
      const item = event.item;
      if (!item || typeof item !== 'object') {
        return { events };
      }
      if (item.type === 'reasoning') {
        const text = extractExecItemText(item);
        if (text) {
          events.push(createEvent('thinking_delta', { text }));
        }
      } else if (item.type === 'agent_message' || item.type === 'agentMessage') {
        const text = extractExecItemText(item);
        if (text) {
          events.push(createEvent('text_delta', { text }));
        }
      } else if (item.type === 'command_execution' || item.type === 'commandExecution') {
        const callId = item.call_id || item.callId || item.id || '';
        const output = item.aggregated_output ?? item.aggregatedOutput ?? item.output;
        if (typeof output === 'string' && output.length > 0) {
          events.push(createEvent('command_output', { callId, chunk: output }));
        }
        const exitCode =
          typeof item.exit_code === 'number'
            ? item.exit_code
            : typeof item.exitCode === 'number'
              ? item.exitCode
              : item.status === 'failed' || item.status === 'declined'
                ? 1
                : 0;
        events.push(createEvent('command_end', { callId, exitCode }));
      } else if (item.type === 'file_change' || item.type === 'fileChange') {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        for (const change of changes) {
          if (!change || typeof change !== 'object') {
            continue;
          }
          const path = change.path || change.kind?.move_path || '';
          const payload = {
            path,
            kind: mapFileChangeKind(change.kind),
          };
          if (typeof change.diff === 'string') {
            payload.diff = change.diff;
          }
          events.push(createEvent('file_change', payload));
        }
      } else if (item.type === 'error' && item.message) {
        events.push(createEvent('status', { message: item.message }));
      }
      return { events };
    }

    case 'agent_message_delta':
    case 'agent_message': {
      const text = event.delta ?? event.message ?? event.text ?? '';
      if (typeof text === 'string' && text.length > 0) {
        events.push(createEvent('text_delta', { text }));
      }
      return { events };
    }

    case 'agent_reasoning_delta':
    case 'reasoning_delta':
    case 'agent_reasoning': {
      const text = event.delta ?? event.text ?? '';
      if (typeof text === 'string' && text.length > 0) {
        events.push(createEvent('thinking_delta', { text }));
      }
      return { events };
    }

    case 'exec_command_begin': {
      const callId = event.call_id || event.callId || randomUUID();
      const command = formatCommand(event.command ?? event.cmd);
      const payload = { callId, command };
      if (event.cwd) {
        payload.cwd = event.cwd;
      }
      events.push(createEvent('command_start', payload));
      return { events };
    }

    case 'exec_command_output_delta': {
      const callId = event.call_id || event.callId || '';
      const rawChunk = event.chunk ?? event.delta ?? '';
      const chunk =
        typeof rawChunk === 'string'
          ? rawChunk
          : Buffer.isBuffer(rawChunk)
            ? rawChunk.toString('utf8')
            : '';
      if (chunk.length > 0) {
        events.push(createEvent('command_output', { callId, chunk }));
      }
      return { events };
    }

    case 'exec_command_end': {
      const callId = event.call_id || event.callId || '';
      const exitCode = typeof event.exit_code === 'number' ? event.exit_code : event.exitCode ?? 0;
      events.push(createEvent('command_end', { callId, exitCode }));
      return { events };
    }

    case 'turn.completed': {
      const usage = normalizeTokenUsage(event.usage ?? event.token_usage ?? event.tokenUsage);
      return {
        events,
        ...(usage ? { usage } : {}),
        turnDone: { status: 'completed' },
      };
    }

    case 'turn.failed': {
      const errMsg =
        typeof event.error === 'string'
          ? event.error
          : event.error?.message || event.message || 'Codex exec turn failed';
      const usage = normalizeTokenUsage(event.usage ?? event.token_usage ?? event.tokenUsage);
      return {
        events,
        ...(usage ? { usage } : {}),
        error: errMsg,
        turnDone: { status: 'failed', error: errMsg },
      };
    }

    case 'error': {
      const errMsg =
        typeof event.error === 'string'
          ? event.error
          : event.error?.message || event.message || 'Codex exec error';
      events.push(createEvent('status', { message: errMsg }));
      return { events, error: errMsg };
    }

    default:
      return { events };
  }
}

export class CodexExecAdapter {
  /**
   * @param {object} [options]
   * @param {string | null} [options.binPath]
   * @param {Record<string, string | undefined>} [options.env]
   */
  constructor({ binPath = null, env = process.env } = {}) {
    this.binPath = binPath;
    this.env = env;
    this._activeTurns = new Map();
    this._shuttingDown = false;
  }

  _resolveCodexHome() {
    if (this.env.CODEX_HOME) {
      return this.env.CODEX_HOME;
    }
    if (this.env.HOME) {
      return join(this.env.HOME, '.codex');
    }
    return null;
  }

  async getStatus() {
    if (!this.binPath) {
      return {
        available: false,
        mode: 'exec-fallback',
        binPath: null,
        version: null,
        codexHome: this._resolveCodexHome(),
        needsLogin: false,
        supportsApprovals: false,
        supportsSteer: false,
        error: 'Codex binary not found',
      };
    }

    const probe = await probeCodexVersion(this.binPath, this.env);
    return {
      available: Boolean(probe.ok),
      mode: 'exec-fallback',
      binPath: this.binPath,
      version: probe.version,
      codexHome: this._resolveCodexHome(),
      needsLogin: false,
      supportsApprovals: false,
      supportsSteer: false,
      error: probe.ok ? null : probe.error,
    };
  }

  async listModels() {
    return [];
  }

  async startTurn({
    thread,
    turnId,
    prompt,
    onEvent,
    onProviderThreadId,
    onProviderTurnId,
    onUsage,
    onDone,
    onError,
  }) {
    if (this._shuttingDown) {
      throw new Error('CodexExecAdapter is shutting down');
    }
    if (!this.binPath) {
      throw new Error('Codex binary not found');
    }
    if (this._activeTurns.has(thread.id)) {
      const err = new Error(`A turn is already active for thread ${thread.id}`);
      err.statusCode = 409;
      throw err;
    }

    const { sandboxMode } = mapPermissionMode(thread.permissionMode);
    const cwd = thread.cwd || process.cwd();
    const optionalFlags = [];
    if (thread.model && thread.model !== 'default') {
      optionalFlags.push('-m', thread.model);
    }
    if (thread.reasoningEffort) {
      optionalFlags.push('-c', `model_reasoning_effort=${thread.reasoningEffort}`);
    }

    const args = thread.providerThreadId
      ? ['exec', 'resume', '--json', '--skip-git-repo-check', ...optionalFlags, thread.providerThreadId, '-']
      : ['exec', '--json', '--color', 'never', '--skip-git-repo-check', '-C', cwd, '-s', sandboxMode, ...optionalFlags, '-'];

    const child = spawn(this.binPath, args, {
      cwd,
      env: buildCodexEnv(this.env),
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const turnCtx = {
      threadId: thread.id,
      providerThreadId: thread.providerThreadId || null,
      turnId,
      child,
      done: false,
      abortRequested: false,
      stdoutBuffer: '',
      stderrTail: '',
      lastError: null,
      reportedTurnDone: null,
      killTimer: null,
    };
    this._activeTurns.set(thread.id, turnCtx);

    const finalize = (result) => {
      if (turnCtx.done) {
        return;
      }
      turnCtx.done = true;
      if (turnCtx.killTimer) {
        clearTimeout(turnCtx.killTimer);
        turnCtx.killTimer = null;
      }
      if (this._activeTurns.get(thread.id) === turnCtx) {
        this._activeTurns.delete(thread.id);
      }
      onDone?.(result);
    };

    const handleLine = (line) => {
      const parsed = parseExecJsonLine(line);
      if (parsed.providerThreadId && parsed.providerThreadId !== turnCtx.providerThreadId) {
        turnCtx.providerThreadId = parsed.providerThreadId;
        onProviderThreadId?.(parsed.providerThreadId);
      }
      for (const ev of parsed.events) {
        onEvent?.(ev);
      }
      if (parsed.usage) {
        onUsage?.(parsed.usage);
      }
      if (parsed.error) {
        turnCtx.lastError = parsed.error;
        onError?.(parsed.error);
      }
      if (parsed.turnDone) {
        turnCtx.reportedTurnDone = parsed.turnDone;
      }
    };

    child.stdin?.on('error', () => {
      // ignore EPIPE on early exit
    });
    if (child.stdin && !child.stdin.destroyed) {
      child.stdin.end(prompt);
    }

    child.stdout?.on('data', (chunk) => {
      turnCtx.stdoutBuffer += chunk.toString('utf8');
      let idx = turnCtx.stdoutBuffer.indexOf('\n');
      while (idx !== -1) {
        const rawLine = turnCtx.stdoutBuffer.slice(0, idx).replace(/\r$/, '');
        turnCtx.stdoutBuffer = turnCtx.stdoutBuffer.slice(idx + 1);
        if (rawLine.trim()) {
          handleLine(rawLine);
        }
        idx = turnCtx.stdoutBuffer.indexOf('\n');
      }
    });

    child.stderr?.on('data', (chunk) => {
      turnCtx.stderrTail = (turnCtx.stderrTail + chunk.toString('utf8')).slice(-8192);
    });

    child.on('error', (err) => {
      const errMsg = err?.message || 'Failed to spawn codex exec';
      if (!turnCtx.lastError) {
        onError?.(errMsg);
      }
      finalize({ status: 'failed', error: errMsg });
    });

    child.on('close', (code, signal) => {
      const trailing = turnCtx.stdoutBuffer.trim();
      turnCtx.stdoutBuffer = '';
      if (trailing) {
        handleLine(trailing);
      }

      if (turnCtx.abortRequested || this._shuttingDown) {
        finalize({ status: 'aborted' });
        return;
      }
      if (turnCtx.reportedTurnDone) {
        finalize(turnCtx.reportedTurnDone);
        return;
      }
      if (code === 0) {
        finalize({ status: 'completed' });
        return;
      }
      const stderrMsg = turnCtx.stderrTail.trim();
      const errMsg =
        turnCtx.lastError ||
        stderrMsg ||
        (signal ? `codex exec killed by signal ${signal}` : `codex exec exited with code ${code}`);
      if (!turnCtx.lastError) {
        onError?.(errMsg);
      }
      finalize({ status: 'failed', error: errMsg });
    });

    onProviderTurnId?.(turnId);
    return {
      providerThreadId: turnCtx.providerThreadId,
      providerTurnId: turnId,
    };
  }

  async steerTurn() {
    const err = new Error('Steer is not supported in codex exec fallback mode');
    err.statusCode = 501;
    err.code = 'UNSUPPORTED';
    throw err;
  }

  async abortTurn({ thread }) {
    const turnCtx = this._findActiveTurn(thread);
    if (!turnCtx) {
      return { ok: false };
    }
    this._terminateTurnChild(turnCtx);
    return { ok: true };
  }

  _findActiveTurn(thread) {
    if (thread?.id && this._activeTurns.has(thread.id)) {
      return this._activeTurns.get(thread.id);
    }
    if (thread?.providerThreadId) {
      for (const turnCtx of this._activeTurns.values()) {
        if (turnCtx.providerThreadId === thread.providerThreadId) {
          return turnCtx;
        }
      }
    }
    return null;
  }

  _terminateTurnChild(turnCtx) {
    turnCtx.abortRequested = true;
    const child = turnCtx.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    try {
      child.kill('SIGTERM');
    } catch {
      return;
    }
    if (!turnCtx.killTimer) {
      turnCtx.killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, 2000);
      turnCtx.killTimer.unref?.();
    }
  }

  async respondApproval() {
    return false;
  }

  async shutdown() {
    this._shuttingDown = true;
    const active = Array.from(this._activeTurns.values());
    if (active.length === 0) {
      return;
    }

    await Promise.all(
      active.map(
        (turnCtx) =>
          new Promise((resolve) => {
            const child = turnCtx.child;
            if (!child || child.exitCode !== null || child.signalCode !== null) {
              resolve();
              return;
            }
            const timer = setTimeout(resolve, 2500);
            timer.unref?.();
            child.once('close', () => {
              clearTimeout(timer);
              resolve();
            });
            this._terminateTurnChild(turnCtx);
          }),
      ),
    );
  }
}
