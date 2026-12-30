import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { openExternalUrl, validateExternalHttpUrl } from './fs-picker.mjs';
import { readFilePreview } from './file-preview.mjs';

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;

const STATIC_MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'application/javascript; charset=utf-8'],
  ['.mjs', 'application/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml; charset=utf-8'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon'],
]);

function createHttpError(statusCode, message, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function decodePathParam(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw createHttpError(400, 'Invalid path parameter encoding', 'INVALID_PARAM');
  }
}

function hasTraversalOrNull(rawPathname, decodedPathname) {
  if (rawPathname.includes('\0') || decodedPathname.includes('\0')) {
    return true;
  }
  const rawSegments = rawPathname.split(/[\\/]/);
  if (rawSegments.some((seg) => seg === '..')) {
    return true;
  }
  const decodedSegments = decodedPathname.split(/[\\/]/);
  return decodedSegments.some((seg) => seg === '..');
}

function resolvePublicRoot(publicDir) {
  const abs = resolve(publicDir || '.');
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Locate Antigravity's injected sidecar preload script if present on disk.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function findPreloadJs(env = process.env) {
  const candidates = [];
  if (env?.ANTIGRAVITY_APP_DATA_DIR) {
    candidates.push(join(env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'));
  }
  const home = env?.HOME || homedir();
  if (home) {
    candidates.push(join(home, '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'));
  }
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) {
        return readFileSync(candidate, 'utf8');
      }
    } catch {
      // Ignore unreadable candidate and fall through to next path.
    }
  }
  return '';
}

/**
 * Constant-time verification of the sidecar UI token from header or query string.
 * @param {import('node:http').IncomingMessage} req
 * @param {URL | string} url
 * @param {string} expectedToken
 * @returns {boolean}
 */
export function verifySidecarToken(req, url, expectedToken) {
  if (typeof expectedToken !== 'string' || !expectedToken) {
    return false;
  }
  const rawHeader = req?.headers?.['x-sidecar-token'];
  const headerToken = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  let queryToken = '';
  if (url && typeof url === 'object' && url.searchParams) {
    queryToken = url.searchParams.get('token') || '';
  } else if (typeof url === 'string') {
    try {
      queryToken = new URL(url, 'http://127.0.0.1').searchParams.get('token') || '';
    } catch {
      queryToken = '';
    }
  }
  const provided = typeof headerToken === 'string' && headerToken.length > 0 ? headerToken : queryToken;
  if (typeof provided !== 'string' || !provided) {
    return false;
  }
  const providedBuf = Buffer.from(provided, 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(providedBuf, expectedBuf);
}

/**
 * Parse a JSON object request body up to maxBytes (default 2 MiB).
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [maxBytes]
 * @returns {Promise<Record<string, any>>}
 */
export function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolvePromise, reject) => {
    const declaredLen = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      req.resume();
      reject(createHttpError(413, 'Request body exceeds 2 MiB limit', 'PAYLOAD_TOO_LARGE'));
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        req.resume();
        fail(createHttpError(413, 'Request body exceeds 2 MiB limit', 'PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolvePromise({});
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        reject(createHttpError(400, 'Invalid JSON request body', 'INVALID_JSON'));
        return;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(createHttpError(400, 'Request body must be a JSON object', 'INVALID_JSON_OBJECT'));
        return;
      }
      resolvePromise(parsed);
    };

    const onError = (err) => {
      fail(err);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

const API_ROUTES = [
  {
    method: 'GET',
    pattern: /^\/api\/health$/,
    status: 200,
    handler: ({ startedAt }) => ({
      ok: true,
      pid: process.pid,
      startedAt,
      ts: Date.now(),
    }),
  },
  {
    method: 'POST',
    pattern: /^\/api\/system\/restart$/,
    status: 200,
    handler: async ({ orchestrator, bus, onRestart }) => {
      const pid = process.pid;
      try {
        bus?.broadcast?.('system_restarting', { pid, ts: Date.now() });
      } catch {
        // Best-effort notification.
      }
      if (typeof onRestart === 'function') {
        const timer = setTimeout(() => {
          Promise.resolve(onRestart()).catch(() => {});
        }, 80);
        timer.unref?.();
        return { ok: true, mode: 'process-restart', pid };
      }
      await orchestrator.restartProvider?.();
      return { ok: true, mode: 'provider-restart', pid };
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/system\/open-url$/,
    status: 200,
    handler: async ({ req, openExternalUrlImpl }) => {
      const body = await readJsonBody(req);
      const safeUrl = validateExternalHttpUrl(body?.url);
      if (!safeUrl) {
        throw createHttpError(400, 'Invalid URL: only http:// and https:// are allowed', 'INVALID_URL');
      }
      await openExternalUrlImpl(safeUrl);
      return { ok: true, url: safeUrl };
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/bootstrap$/,
    status: 200,
    handler: ({ orchestrator }) => orchestrator.bootstrap(),
  },
  {
    method: 'GET',
    pattern: /^\/api\/cli-settings$/,
    status: 200,
    handler: ({ orchestrator }) => orchestrator.getCliSettings(),
  },
  {
    method: 'POST',
    pattern: /^\/api\/cli-settings\/feature$/,
    status: 200,
    handler: async ({ req, orchestrator }) => {
      const body = await readJsonBody(req);
      if (typeof body?.name !== 'string' || !body.name.trim()) {
        throw createHttpError(400, 'name must be a non-empty string', 'INVALID_FEATURE_NAME');
      }
      if (typeof body?.enabled !== 'boolean') {
        throw createHttpError(400, 'enabled must be a boolean', 'INVALID_FEATURE_ENABLED');
      }
      return orchestrator.setExperimentalFeature(body.name.trim(), body.enabled);
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/threads\/([^/]+)\/goal$/,
    status: 200,
    handler: ({ match, orchestrator }) => orchestrator.getThreadGoal(decodePathParam(match[1])),
  },
  {
    method: 'POST',
    pattern: /^\/api\/threads\/([^/]+)\/goal$/,
    status: 200,
    handler: async ({ req, match, orchestrator }) => {
      const body = await readJsonBody(req);
      const goalInput = {};
      if (body.objective !== undefined) {
        if (typeof body.objective !== 'string' || !body.objective.trim()) {
          throw createHttpError(400, 'objective must be a non-empty string', 'INVALID_GOAL_OBJECTIVE');
        }
        goalInput.objective = body.objective.trim();
      }
      if (body.status !== undefined) {
        if (typeof body.status !== 'string' || !body.status.trim()) {
          throw createHttpError(400, 'status must be a non-empty string', 'INVALID_GOAL_STATUS');
        }
        goalInput.status = body.status.trim();
      }
      if (body.tokenBudget !== undefined) {
        if (
          body.tokenBudget !== null &&
          (typeof body.tokenBudget !== 'number' || !Number.isFinite(body.tokenBudget) || body.tokenBudget < 0)
        ) {
          throw createHttpError(400, 'tokenBudget must be a non-negative number or null', 'INVALID_GOAL_BUDGET');
        }
        goalInput.tokenBudget = body.tokenBudget;
      }
      return orchestrator.setThreadGoal(decodePathParam(match[1]), goalInput);
    },
  },
  {
    method: 'DELETE',
    pattern: /^\/api\/threads\/([^/]+)\/goal$/,
    status: 200,
    handler: ({ match, orchestrator }) => orchestrator.clearThreadGoal(decodePathParam(match[1])),
  },
  {
    method: 'GET',
    pattern: /^\/api\/events$/,
    sse: true,
    handler: ({ req, res, bus }) => {
      bus.addClient(req, res);
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/events\/poll$/,
    status: 200,
    handler: ({ url, bus }) => {
      const since = Number(url.searchParams.get('since') || 0);
      if (typeof bus?.getEventsSince === 'function') {
        return bus.getEventsSince(since);
      }
      return { headSeq: 0, reset: false, events: [] };
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/fs\/browse$/,
    status: 200,
    handler: ({ url, orchestrator }) => {
      const dirPath = url.searchParams.get('path') || '';
      const showHidden = url.searchParams.get('showHidden') === 'true' || url.searchParams.get('showHidden') === '1';
      return orchestrator.browseDirectory({ path: dirPath, showHidden });
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/fs\/pick-directory$/,
    status: 200,
    handler: async ({ req, orchestrator }) => {
      const body = await readJsonBody(req);
      return orchestrator.pickDirectory({ initialPath: body?.initialPath || '' });
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/fs\/pick-files$/,
    status: 200,
    handler: async ({ req, orchestrator }) => {
      const body = await readJsonBody(req);
      return orchestrator.pickFiles({ initialPath: body?.initialPath || '' });
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/uploads$/,
    status: 201,
    handler: async ({ req, orchestrator }) => {
      const body = await readJsonBody(req, 34 * 1024 * 1024);
      return orchestrator.uploadFile(body);
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/files\/read$/,
    status: 200,
    handler: ({ url, orchestrator }) => {
      const filePath = url.searchParams.get('path') || '';
      let cwd = url.searchParams.get('cwd') || '';
      let projectRoot = '';
      const threadId = url.searchParams.get('threadId') || '';
      if (threadId && typeof orchestrator?.getThreadDetail === 'function') {
        try {
          const detail = orchestrator.getThreadDetail(threadId);
          const thread = detail?.thread || null;
          if (!cwd && thread?.cwd) cwd = thread.cwd;
          if (thread?.projectId && typeof orchestrator?.getProject === 'function') {
            const project = orchestrator.getProject(thread.projectId);
            if (project?.rootPath) projectRoot = project.rootPath;
          }
        } catch (err) {
          if (!cwd) throw err;
        }
      }
      return readFilePreview({ path: filePath, cwd, projectRoot });
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/fs\/search$/,
    status: 200,
    handler: ({ url, orchestrator }) => {
      const root = url.searchParams.get('root') || '';
      const query = url.searchParams.get('q') || '';
      return orchestrator.searchWorkspaceFiles({ root, query });
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/threads\/([^/]+)\/side-chat$/,
    status: 200,
    handler: ({ url, match, orchestrator }) => {
      const sideChatId = url.searchParams.get('sideChatId') || null;
      return orchestrator.getSideChat(decodePathParam(match[1]), { sideChatId });
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/threads\/([^/]+)\/side-chat\/sessions$/,
    status: 201,
    handler: async ({ req, match, orchestrator }) => {
      const body = await readJsonBody(req);
      return orchestrator.createSideChat(decodePathParam(match[1]), body);
    },
  },
  {
    method: 'PATCH',
    pattern: /^\/api\/threads\/([^/]+)\/side-chat\/sessions\/([^/]+)$/,
    status: 200,
    handler: async ({ req, match, orchestrator }) => {
      const body = await readJsonBody(req);
      return orchestrator.updateSideChat(decodePathParam(match[1]), decodePathParam(match[2]), body);
    },
  },
  {
    method: 'DELETE',
    pattern: /^\/api\/threads\/([^/]+)\/side-chat\/sessions\/([^/]+)$/,
    status: 200,
    handler: ({ match, orchestrator }) =>
      orchestrator.deleteSideChat(decodePathParam(match[1]), decodePathParam(match[2])),
  },
  {
    method: 'POST',
    pattern: /^\/api\/threads\/([^/]+)\/side-chat\/turns$/,
    status: 202,
    handler: async ({ req, match, orchestrator }) => {
      const body = await readJsonBody(req);
      return orchestrator.startSideChatTurn(decodePathParam(match[1]), body);
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/threads\/([^/]+)\/side-chat\/abort$/,
    status: 200,
    handler: async ({ req, match, orchestrator }) => {
      const body = await readJsonBody(req);
      return orchestrator.abortSideChatTurn(decodePathParam(match[1]), {
        sideChatId: body.sideChatId || null,
      });
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/threads\/([^/]+)\/side-chat\/reset$/,
    status: 200,
    handler: async ({ req, match, orchestrator }) => {
      const body = await readJsonBody(req);
      return orchestrator.resetSideChat(decodePathParam(match[1]), {
        sideChatId: body.sideChatId || null,
      });
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/subagents\/([^/]+)$/,
    status: 200,
    handler: ({ match, orchestrator }) => orchestrator.getSubagentDetail(decodePathParam(match[1])),
  },
  {
    method: 'GET',
    pattern: /^\/api\/skills$/,
    status: 200,
    handler: ({ url, orchestrator }) => {
      const cwd = url.searchParams.get('cwd') || '';
      const forceReload = url.searchParams.get('forceReload') === 'true' || url.searchParams.get('forceReload') === '1';
      return orchestrator.listSkills({ cwd, forceReload });
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/commands$/,
    status: 200,
    handler: ({ url, orchestrator }) => {
      const cwd = url.searchParams.get('cwd') || '';
      const forceReload = url.searchParams.get('forceReload') === 'true' || url.searchParams.get('forceReload') === '1';
      return orchestrator.listCommands({ cwd, forceReload });
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/plugins$/,
    status: 200,
    handler: ({ orchestrator }) => orchestrator.listPlugins(),
  },
  {
    method: 'GET',
    pattern: /^\/api\/mcp-servers$/,
    status: 200,
    handler: ({ url, orchestrator }) => {
      const threadId = url.searchParams.get('threadId') || null;
      return orchestrator.listMcpServers({ threadId });
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/threads\/([^/]+)\/compact$/,
    status: 200,
    handler: ({ match, orchestrator }) => orchestrator.compactThread(decodePathParam(match[1])),
  },
  {
    method: 'POST',
    pattern: /^\/api\/threads\/([^/]+)\/revert$/,
    status: 200,
    handler: async ({ req, match, orchestrator }) => {
      const body = await readJsonBody(req);
      return orchestrator.revertThread(decodePathParam(match[1]), body);
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/threads\/([^/]+)\/fork$/,
    status: 201,
    handler: async ({ req, match, orchestrator }) => {
      const body = await readJsonBody(req);
      return orchestrator.forkThread(decodePathParam(match[1]), body);
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/threads\/([^/]+)\/review$/,
    status: 202,
    handler: async ({ req, match, orchestrator }) => {
      const body = await readJsonBody(req);
      return orchestrator.startReview(decodePathParam(match[1]), body);
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/projects$/,
    status: 201,
    handler: async ({ req, orchestrator }) => {
      const body = await readJsonBody(req);
      return orchestrator.addProject(body);
    },
  },
  {
    method: 'DELETE',
    pattern: /^\/api\/projects\/([^/]+)$/,
    status: 200,
    handler: ({ match, orchestrator }) => orchestrator.removeProject(decodePathParam(match[1])),
  },
  {
    method: 'POST',
    pattern: /^\/api\/threads$/,
    status: 201,
    handler: async ({ req, orchestrator }) => {
      const body = await readJsonBody(req);
      return orchestrator.createThread(body);
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/threads\/([^/]+)$/,
    status: 200,
    handler: ({ match, orchestrator }) => orchestrator.getThreadDetail(decodePathParam(match[1])),
  },
  {
    method: 'PATCH',
    pattern: /^\/api\/threads\/([^/]+)$/,
    status: 200,
    handler: async ({ req, match, orchestrator }) => {
      const body = await readJsonBody(req);
      return orchestrator.updateThread(decodePathParam(match[1]), body);
    },
  },
  {
    method: 'DELETE',
    pattern: /^\/api\/threads\/([^/]+)$/,
    status: 200,
    handler: async ({ req, url, match, orchestrator }) => {
      const body = await readJsonBody(req);
      const qVal = url.searchParams.get('removeWorktree');
      const removeWorktree = qVal !== null ? (qVal === 'true' || qVal === '1') : Boolean(body?.removeWorktree);
      return orchestrator.deleteThread(decodePathParam(match[1]), { removeWorktree });
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/threads\/([^/]+)\/turns$/,
    status: 202,
    handler: async ({ req, match, orchestrator }) => {
      const body = await readJsonBody(req);
      return orchestrator.startTurn(decodePathParam(match[1]), body);
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/threads\/([^/]+)\/steer$/,
    status: 200,
    handler: async ({ req, match, orchestrator }) => {
      const body = await readJsonBody(req);
      return orchestrator.steerTurn(decodePathParam(match[1]), body);
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/threads\/([^/]+)\/queue$/,
    status: 200,
    handler: ({ match, orchestrator }) => orchestrator.getThreadQueue(decodePathParam(match[1])),
  },
  {
    method: 'POST',
    pattern: /^\/api\/threads\/([^/]+)\/queue$/,
    status: 201,
    handler: async ({ req, match, orchestrator }) => {
      const body = await readJsonBody(req);
      return orchestrator.enqueueTurn(decodePathParam(match[1]), body);
    },
  },
  {
    method: 'DELETE',
    pattern: /^\/api\/threads\/([^/]+)\/queue\/([^/]+)$/,
    status: 200,
    handler: ({ match, orchestrator }) =>
      orchestrator.removeQueuedTurn(decodePathParam(match[1]), decodePathParam(match[2])),
  },
  {
    method: 'POST',
    pattern: /^\/api\/threads\/([^/]+)\/queue\/([^/]+)\/steer$/,
    status: 200,
    handler: ({ match, orchestrator }) =>
      orchestrator.steerQueuedTurn(decodePathParam(match[1]), decodePathParam(match[2])),
  },
  {
    method: 'POST',
    pattern: /^\/api\/threads\/([^/]+)\/abort$/,
    status: 200,
    handler: ({ match, orchestrator }) => orchestrator.abortTurn(decodePathParam(match[1])),
  },
  {
    method: 'POST',
    pattern: /^\/api\/approvals\/([^/]+)$/,
    status: 200,
    handler: async ({ req, match, orchestrator }) => {
      const body = await readJsonBody(req);
      return orchestrator.resolveApproval(decodePathParam(match[1]), body);
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/threads\/([^/]+)\/diff$/,
    status: 200,
    handler: ({ match, orchestrator }) => orchestrator.getThreadDiff(decodePathParam(match[1])),
  },
  {
    method: 'POST',
    pattern: /^\/api\/threads\/([^/]+)\/worktree\/merge$/,
    status: 200,
    handler: async ({ req, match, orchestrator }) => {
      const body = await readJsonBody(req);
      return orchestrator.mergeWorktree(decodePathParam(match[1]), body);
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/threads\/([^/]+)\/worktree\/cleanup$/,
    status: 200,
    handler: ({ match, orchestrator }) => orchestrator.cleanupWorktree(decodePathParam(match[1])),
  },
];

function serveStaticAsset(req, res, rawPathname, decodedPath, publicDir) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'method not allowed', code: 'METHOD_NOT_ALLOWED' });
    return;
  }
  if (hasTraversalOrNull(rawPathname, decodedPath)) {
    sendJson(res, 403, { error: 'forbidden', code: 'FORBIDDEN' });
    return;
  }

  const rootReal = resolvePublicRoot(publicDir);
  const relPath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const candidate = resolve(rootReal, relPath || 'index.html');
  if (candidate !== rootReal && !candidate.startsWith(rootReal + sep)) {
    sendJson(res, 403, { error: 'forbidden', code: 'FORBIDDEN' });
    return;
  }

  const ext = extname(candidate).toLowerCase();
  const mimeType = STATIC_MIME_TYPES.get(ext);
  if (!mimeType) {
    sendJson(res, 404, { error: 'not found', code: 'NOT_FOUND' });
    return;
  }

  let realFile;
  try {
    realFile = realpathSync(candidate);
  } catch {
    sendJson(res, 404, { error: 'not found', code: 'NOT_FOUND' });
    return;
  }

  if (realFile !== rootReal && !realFile.startsWith(rootReal + sep)) {
    sendJson(res, 403, { error: 'forbidden', code: 'FORBIDDEN' });
    return;
  }

  let st;
  try {
    st = statSync(realFile);
  } catch {
    sendJson(res, 404, { error: 'not found', code: 'NOT_FOUND' });
    return;
  }

  if (!st.isFile()) {
    sendJson(res, 404, { error: 'not found', code: 'NOT_FOUND' });
    return;
  }

  const content = readFileSync(realFile);
  res.writeHead(200, {
    'Content-Type': mimeType,
    'Content-Length': content.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : content);
}

/**
 * Create the local Sidecar HTTP + SSE server.
 * @param {{ orchestrator: any, bus: any, publicDir: string, token?: string, env?: NodeJS.ProcessEnv, onRestart?: () => void | Promise<void>, startedAt?: number }} options
 * @returns {import('node:http').Server}
 */
export function createHttpServer({
  orchestrator,
  bus,
  publicDir,
  token = '',
  env = process.env,
  onRestart,
  openExternalUrlImpl = openExternalUrl,
  startedAt = Date.now(),
} = {}) {
  const expectedToken = typeof token === 'string' ? token : '';

  return createServer(async (req, res) => {
    const rawUrl = req.url || '/';
    const rawPathname = rawUrl.split('?')[0];
    let url;
    try {
      url = new URL(rawUrl, 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { error: 'invalid request url', code: 'INVALID_URL' });
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/preload.js') {
      const preloadBuf = Buffer.from(findPreloadJs(env), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Content-Length': preloadBuf.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : preloadBuf);
      return;
    }

    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      if (!verifySidecarToken(req, url, expectedToken)) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }

      let matchedRoute = null;
      let matchedResult = null;
      for (const route of API_ROUTES) {
        if (route.method !== req.method) continue;
        const m = route.pattern.exec(url.pathname);
        if (m) {
          matchedRoute = route;
          matchedResult = m;
          break;
        }
      }

      if (!matchedRoute) {
        sendJson(res, 404, { error: 'not found', code: 'NOT_FOUND' });
        return;
      }

      try {
        const result = await matchedRoute.handler({
          req,
          res,
          url,
          match: matchedResult,
          orchestrator,
          bus,
          onRestart,
          openExternalUrlImpl,
          startedAt,
        });
        if (matchedRoute.sse) {
          return;
        }
        sendJson(res, matchedRoute.status ?? 200, result ?? { ok: true });
      } catch (err) {
        if (res.headersSent) {
          if (!res.writableEnded) res.end();
          return;
        }
        const statusCode =
          Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode <= 599
            ? err.statusCode
            : 500;
        const extraHeaders = statusCode === 413 ? { Connection: 'close' } : {};
        sendJson(
          res,
          statusCode,
          {
            error: err?.message || 'Internal server error',
            ...(err?.code ? { code: err.code } : {}),
          },
          extraHeaders
        );
      }
      return;
    }

    let decodedPath;
    try {
      decodedPath = decodeURIComponent(url.pathname);
    } catch {
      sendJson(res, 400, { error: 'invalid path encoding', code: 'INVALID_PATH' });
      return;
    }

    serveStaticAsset(req, res, rawPathname, decodedPath, publicDir);
  });
}

/**
 * Start the Sidecar HTTP server strictly bound to 127.0.0.1.
 * @param {{ orchestrator: any, bus: any, publicDir: string, port?: number, token?: string, env?: NodeJS.ProcessEnv, onRestart?: () => void | Promise<void> }} options
 * @returns {Promise<{ server: import('node:http').Server, port: number, origin: string, close: () => Promise<void> }>}
 */
export async function startHttpServer({
  orchestrator,
  bus,
  publicDir,
  port,
  token,
  env = process.env,
  onRestart,
  openExternalUrlImpl = openExternalUrl,
} = {}) {
  const resolvedPort = port ?? Number(env.ANTIGRAVITY_SIDECAR_WEB_PORT || env.CODEX_DECK_PORT || 0);
  if (!Number.isInteger(resolvedPort) || resolvedPort < 0 || resolvedPort > 65535) {
    throw createHttpError(400, `Invalid HTTP port: ${resolvedPort}`, 'INVALID_PORT');
  }
  const resolvedToken =
    typeof token === 'string'
      ? token
      : String(env.ANTIGRAVITY_SIDECAR_UI_TOKEN || env.CODEX_DECK_TOKEN || '');

  const startedAt = Date.now();
  const server = createHttpServer({
    orchestrator,
    bus,
    publicDir,
    token: resolvedToken,
    env,
    onRestart,
    openExternalUrlImpl,
    startedAt,
  });

  await new Promise((resolvePromise, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolvePromise();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(resolvedPort, '127.0.0.1');
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : resolvedPort;
  const origin = `http://127.0.0.1:${actualPort}`;

  const close = () =>
    new Promise((resolvePromise) => {
      try {
        bus?.closeAll?.();
      } catch {
        // Best-effort SSE teardown during shutdown.
      }
      if (!server.listening) {
        resolvePromise();
        return;
      }
      server.close(() => resolvePromise());
      server.closeAllConnections?.();
    });

  return { server, port: actualPort, origin, close };
}
