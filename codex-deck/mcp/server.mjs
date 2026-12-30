import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { startSidecar } from '../sidecars/codex-deck/main.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');
const PUBLIC_DIR = join(PLUGIN_ROOT, 'sidecars', 'codex-deck', 'public');
export const UI_STYLE_FILES = [
  'styles/00-tokens.css',
  'styles/10-layout.css',
  'styles/20-sidebar.css',
  'styles/30-chat.css',
  'styles/40-composer.css',
  'styles/50-diff-preview.css',
  'styles/60-side-chat.css',
  'styles/70-modals-status.css',
  'styles/80-responsive.css',
];
export const UI_SCRIPT_FILES = [
  'markdown.js',
  'diff.js',
  'state.js',
  'api.js',
  'views/ui-helpers.js',
  'views/chat-view.js',
  'views/sidebar-view.js',
  'views/composer-view.js',
  'views/drawer-view.js',
  'views/modals-view.js',
  'app.js',
];

function readPublicFile(publicDir, relPath) {
  return readFileSync(join(publicDir, ...relPath.split('/')), 'utf8');
}

function readBundledCss(publicDir) {
  return UI_STYLE_FILES.map((file) => readPublicFile(publicDir, file)).join('\n');
}

export const APP_RESOURCE_URI = 'ui://codex-deck/app.html';
export const APP_MIME_TYPE = 'text/html;profile=mcp-app';

function parseDataDirArg(argv = process.argv.slice(2)) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--data_dir=')) {
      const val = arg.slice('--data_dir='.length).trim();
      if (val) return val;
    } else if (arg === '--data_dir' && argv[i + 1]) {
      return argv[i + 1].trim();
    }
  }
  return '';
}

function getRuntimeCandidates({ dataDir = '', env = process.env } = {}) {
  const out = [];
  const push = (p) => {
    if (p && !out.includes(p)) out.push(p);
  };
  if (dataDir) {
    push(join(dataDir, 'runtime.json'));
  }
  const appData = env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
  push(join(appData, 'plugin_data', 'codex-deck', 'runtime.json'));
  push(join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'codex-deck', 'runtime.json'));
  return out;
}

function readSidecarRuntime(candidates) {
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (Number.isInteger(parsed?.port) && parsed.port > 0 && typeof parsed?.token === 'string') {
        return {
          port: parsed.port,
          token: parsed.token,
          origin: parsed.origin || `http://127.0.0.1:${parsed.port}`,
          pid: parsed.pid || null,
          startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : null,
          source: file,
        };
      }
    } catch {
      // Ignore malformed or concurrently rotated runtime file.
    }
  }
  return null;
}

function escapeInlineScript(code) {
  return String(code).replace(/<\/script/gi, '<\\/script');
}

function escapeInlineStyle(css) {
  return String(css).replace(/<\/style/gi, '<\\/style');
}

function buildMcpAppBridgeScript() {
  return `
(function () {
  'use strict';

  var PROTOCOL_VERSION = '2026-01-26';
  var nextRpcId = 1;
  var pending = new Map();
  var hostCapabilities = null;

  function applyHostContext(ctx) {
    if (!ctx || typeof ctx !== 'object') return;
    var root = document.documentElement;
    if (ctx.theme === 'dark' || ctx.theme === 'light') {
      root.style.colorScheme = ctx.theme;
      root.dataset.theme = ctx.theme;
    }
    var hostFontsCss = ctx.styles && ctx.styles.css && typeof ctx.styles.css.fonts === 'string'
      ? ctx.styles.css.fonts.trim()
      : '';
    if (hostFontsCss) {
      var fontStyle = document.getElementById('cd-host-fonts');
      if (!fontStyle) {
        fontStyle = document.createElement('style');
        fontStyle.id = 'cd-host-fonts';
        document.head.appendChild(fontStyle);
      }
      if (fontStyle.textContent !== hostFontsCss) {
        fontStyle.textContent = hostFontsCss;
      }
    }
    var vars = ctx.styles && ctx.styles.variables;
    if (!vars || typeof vars !== 'object') return;
    for (var key in vars) {
      if (Object.prototype.hasOwnProperty.call(vars, key) && typeof vars[key] === 'string') {
        root.style.setProperty(key, vars[key]);
      }
    }
    var map = [
      ['--background', '--color-background-primary'],
      ['--card', '--color-background-secondary'],
      ['--secondary', '--color-background-tertiary'],
      ['--foreground', '--color-text-primary'],
      ['--muted-foreground', '--color-text-secondary'],
      ['--border', '--color-border-primary'],
      ['--card-border', '--color-border-secondary'],
      ['--primary', '--color-text-info'],
      ['--error', '--color-text-danger'],
      ['--warning', '--color-text-warning'],
      ['--success', '--color-text-success'],
      ['--font-family', '--font-sans'],
      ['--editor-font-family', '--font-mono'],
    ];
    for (var i = 0; i < map.length; i++) {
      var targetVar = map[i][0];
      var srcVar = map[i][1];
      if (typeof vars[srcVar] === 'string' && vars[srcVar]) {
        root.style.setProperty(targetVar, vars[srcVar]);
      }
    }
  }

  window.addEventListener('message', function (event) {
    var msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;

    // Host -> App request (e.g., ping)
    if (msg.method && msg.id !== undefined && msg.result === undefined && msg.error === undefined) {
      if (msg.method === 'ping') {
        window.parent.postMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, '*');
      } else {
        window.parent.postMessage({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: 'Method not found: ' + msg.method },
        }, '*');
      }
      return;
    }

    // Host -> App notification
    if (msg.method && msg.id === undefined) {
      if (msg.method === 'ui/notifications/host-context-changed' && msg.params) {
        applyHostContext(msg.params);
      }
      return;
    }

    // Host -> App response
    if (msg.id !== undefined && pending.has(msg.id)) {
      var entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) {
        var rpcErr = new Error(msg.error.message || 'MCP host RPC error');
        if (msg.error.code !== undefined) rpcErr.code = msg.error.code;
        entry.reject(rpcErr);
      } else {
        entry.resolve(msg.result);
      }
    }
  });

  function sendRpc(method, params, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var id = nextRpcId++;
      var timer = setTimeout(function () {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error('MCP bridge timeout on ' + method));
        }
      }, timeoutMs || 190000);
      pending.set(id, {
        resolve: function (v) { clearTimeout(timer); resolve(v); },
        reject: function (e) { clearTimeout(timer); reject(e); },
      });
      window.parent.postMessage({
        jsonrpc: '2.0',
        id: id,
        method: method,
        params: params || {},
      }, '*');
    });
  }

  function sendNotification(method, params) {
    window.parent.postMessage({
      jsonrpc: '2.0',
      method: method,
      params: params || {},
    }, '*');
  }

  var bridgeReady = sendRpc('ui/initialize', {
    appInfo: { name: 'Codex Deck', version: '0.2.0' },
    appCapabilities: {},
    protocolVersion: PROTOCOL_VERSION,
  }, 15000).then(function (initRes) {
    if (initRes && initRes.hostCapabilities && typeof initRes.hostCapabilities === 'object') {
      hostCapabilities = initRes.hostCapabilities;
    }
    if (initRes && initRes.hostContext) {
      applyHostContext(initRes.hostContext);
    }
    sendNotification('ui/notifications/initialized', {});
    return initRes;
  }).catch(function (err) {
    var splash = document.getElementById('boot-splash');
    if (splash) {
      splash.textContent = 'Codex Deck MCP 握手失败：' + ((err && err.message) || String(err));
    }
    throw err;
  });

  async function mcpBridgeFetch(path, options) {
    await bridgeReady;
    var opts = options || {};
    var method = (opts.method || 'GET').toUpperCase();
    var body = undefined;
    if (opts.body !== undefined) {
      if (typeof opts.body === 'string') {
        try { body = JSON.parse(opts.body); } catch { body = opts.body; }
      } else {
        body = opts.body;
      }
    }
    var result = await sendRpc('tools/call', {
      name: 'codex_deck_api',
      arguments: {
        method: method,
        path: String(path || ''),
        ...(body !== undefined ? { body: body } : {}),
      },
    });
    var sc = (result && result.structuredContent) || null;
    if (!sc) {
      var fallbackText = '';
      if (result && Array.isArray(result.content) && result.content[0] && typeof result.content[0].text === 'string') {
        fallbackText = result.content[0].text;
      }
      var errStatus = result && result.isError ? 500 : 200;
      return {
        ok: errStatus >= 200 && errStatus < 300,
        status: errStatus,
        statusText: result && result.isError ? 'Error' : 'OK',
        text: async function () { return fallbackText; },
        json: async function () { return fallbackText ? JSON.parse(fallbackText) : null; },
      };
    }
    var responseText = typeof sc.bodyText === 'string' ? sc.bodyText : JSON.stringify(sc.body ?? null);
    var status = typeof sc.status === 'number' ? sc.status : 200;
    return {
      ok: status >= 200 && status < 300,
      status: status,
      statusText: sc.statusText || (status >= 200 && status < 300 ? 'OK' : 'Error'),
      text: async function () { return responseText; },
      json: async function () { return responseText ? JSON.parse(responseText) : null; },
    };
  }

  window.sidecar = {
    isMcpApp: true,
    fetch: mcpBridgeFetch,
    openLink: async function (url) {
      await bridgeReady;
      return sendRpc('ui/open-link', { url: String(url || '') }, 10000);
    },
    openFile: async function (filePath) {
      await bridgeReady;
      var raw = String(filePath || '').trim();
      if (!raw) return { opened: false, reason: 'empty' };
      var isFileUri = raw.slice(0, 7).toLowerCase() === 'file://';
      var normalized = raw.split(String.fromCharCode(92)).join('/');
      if (/^[A-Za-z]:/.test(normalized)) {
        normalized = '/' + normalized;
      }
      var uri = isFileUri ? raw : ('file://' + encodeURI(normalized));
      try {
        var res = await sendRpc('com.google.antigravity/toggle-aux-pane', {
          tabType: 'fileView',
          uri: uri,
        }, 8000);
        if (res && res.isError) {
          return { opened: false, reason: 'host_declined' };
        }
        return { opened: true, uri: uri };
      } catch (err) {
        return { opened: false, reason: (err && err.message) || 'unsupported' };
      }
    },
    getHostCapabilities: function () { return hostCapabilities; },
    getWorkspaceUris: async function () { return []; },
    onWorkspaceChange: function () { return function () {}; },
  };
})();
`;
}

/**
 * Build a single self-contained HTML document for the MCP App `ui://codex-deck/app.html` resource.
 */
export function buildSelfContainedAppHtml({ publicDir = PUBLIC_DIR } = {}) {
  const css = escapeInlineStyle(readBundledCss(publicDir));
  const scripts = UI_SCRIPT_FILES.map((file) => ({
    file,
    code: escapeInlineScript(readPublicFile(publicDir, file)),
  }));
  const bridge = escapeInlineScript(buildMcpAppBridgeScript());

  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '  <meta charset="UTF-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0">',
    '  <title>Codex Deck</title>',
    `  <style id="cd-app-style">\n${css}\n  </style>`,
    '</head>',
    '<body>',
    '  <div id="app" class="app-shell" data-layout="wide">',
    '    <div id="boot-splash" class="boot-splash">正在加载 Codex Deck...</div>',
    '  </div>',
    '  <script>',
    '    (function () {',
    '      var showBootError = function (msg) {',
    "        var el = document.getElementById('boot-splash');",
    "        if (el) el.textContent = 'Codex Deck 启动失败：' + msg;",
    '      };',
    "      window.addEventListener('error', function (e) { showBootError((e && e.message) || '脚本执行错误'); });",
    "      window.addEventListener('unhandledrejection', function (e) { var r = e && e.reason; showBootError((r && r.message) || String(r || '未知错误')); });",
    '    })();',
    '  </script>',
    `  <script>\n${bridge}\n  </script>`,
    ...scripts.map((s) => `  <script data-module="${s.file}">\n${s.code}\n  </script>`),
    '</body>',
    '</html>',
  ].join('\n');
}

/**
 * Create the MCP protocol handler for Codex Deck's left-sidebar global entrypoint.
 */
export function createMcpAppHandler({
  dataDir = '',
  publicDir = PUBLIC_DIR,
  env = process.env,
  retryDelayMs = 250,
  maxReconnectWaitMs = 2500,
} = {}) {
  const runtimeCandidates = getRuntimeCandidates({ dataDir, env });
  let embeddedSidecar = null;
  let embeddedBootPromise = null;
  let restartPromise = null;

  function buildEmbeddedEnv(token) {
    const nextEnv = {
      ...env,
      ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
      ANTIGRAVITY_SIDECAR_UI_TOKEN: token,
    };
    if (dataDir) {
      nextEnv.CODEX_DECK_DATA_DIR = dataDir;
      const normalized = resolve(dataDir);
      const parent = dirname(normalized);
      if (basename(normalized) === 'codex-deck' && basename(parent) === 'plugin_data') {
        nextEnv.ANTIGRAVITY_APP_DATA_DIR = dirname(parent);
      }
    }
    return nextEnv;
  }

  async function isSidecarHealthy(conn, timeoutMs = 1000) {
    try {
      const res = await fetch(`${conn.origin}/api/health`, {
        method: 'GET',
        headers: { 'x-sidecar-token': conn.token },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return false;
      const json = await res.json().catch(() => null);
      return Boolean(json?.ok);
    } catch {
      return false;
    }
  }

  function startEmbeddedSidecar() {
    if (!embeddedBootPromise) {
      const token = randomUUID();
      embeddedBootPromise = startSidecar({
        allowProcessRestart: false,
        env: buildEmbeddedEnv(token),
      })
        .then((rt) => {
          embeddedSidecar = { ...rt, token };
          return { port: rt.port, token, origin: rt.origin };
        })
        .finally(() => {
          embeddedBootPromise = null;
        });
    }
    return embeddedBootPromise;
  }

  async function ensureBackendConnectionUnlocked() {
    const discovered = readSidecarRuntime(runtimeCandidates);
    if (discovered) {
      if (embeddedSidecar) {
        const isDifferent = discovered.port !== embeddedSidecar.port || discovered.token !== embeddedSidecar.token;
        if (isDifferent) {
          if (await isSidecarHealthy(discovered)) {
            await closeEmbeddedSidecar();
            return discovered;
          }
          return {
            port: embeddedSidecar.port,
            token: embeddedSidecar.token,
            origin: embeddedSidecar.origin,
          };
        }
      }
      return discovered;
    }
    if (embeddedSidecar) {
      return {
        port: embeddedSidecar.port,
        token: embeddedSidecar.token,
        origin: embeddedSidecar.origin,
      };
    }
    return startEmbeddedSidecar();
  }

  async function ensureBackendConnection() {
    if (restartPromise) {
      await restartPromise.catch(() => {});
    }
    return ensureBackendConnectionUnlocked();
  }

  async function closeEmbeddedSidecar() {
    if (!embeddedSidecar) return;
    const rt = embeddedSidecar;
    embeddedSidecar = null;
    try { await rt.close(); } catch {}
    try { await rt.orchestrator.shutdown(); } catch {}
  }

  async function readMcpUiBundle() {
    const css = readBundledCss(publicDir);
    const scripts = UI_SCRIPT_FILES.map((file) => ({
      name: file,
      file,
      code: readPublicFile(publicDir, file),
    }));
    return {
      ok: true,
      css,
      scripts,
      loadedAt: Date.now(),
    };
  }

  async function performSystemRestart() {
    if (embeddedSidecar) {
      await closeEmbeddedSidecar();
      const nextConn = await ensureBackendConnectionUnlocked();
      return {
        content: [{ type: 'text', text: 'POST /api/system/restart -> 200 (embedded-restarted)' }],
        structuredContent: {
          status: 200,
          statusText: 'OK',
          bodyText: JSON.stringify({
            ok: true,
            mode: 'embedded-restarted',
            pid: process.pid,
            origin: nextConn.origin,
          }),
        },
      };
    }

    const conn = readSidecarRuntime(runtimeCandidates);
    if (!conn) {
      const nextConn = await ensureBackendConnectionUnlocked();
      return {
        content: [{ type: 'text', text: 'POST /api/system/restart -> 200 (embedded-started)' }],
        structuredContent: {
          status: 200,
          statusText: 'OK',
          bodyText: JSON.stringify({
            ok: true,
            mode: 'embedded-started',
            pid: process.pid,
            origin: nextConn.origin,
          }),
        },
      };
    }

    const oldPid = conn.pid;
    const restartReqAt = Date.now();
    let restartPayload = null;
    try {
      const res = await fetch(`${conn.origin}/api/system/restart`, {
        method: 'POST',
        headers: { 'x-sidecar-token': conn.token },
        signal: AbortSignal.timeout(4000),
      });
      const text = await res.text();
      if (text) {
        try { restartPayload = JSON.parse(text); } catch {}
      }
    } catch {
      // Transient disconnect is expected when the sidecar exits quickly.
    }

    if (restartPayload?.mode === 'provider-restart') {
      return {
        content: [{ type: 'text', text: 'POST /api/system/restart -> 200 (provider-restart)' }],
        structuredContent: {
          status: 200,
          statusText: 'OK',
          bodyText: JSON.stringify({
            ok: true,
            mode: 'provider-restart',
            oldPid,
            newPid: restartPayload.pid ?? oldPid ?? null,
            origin: conn.origin,
          }),
        },
      };
    }

    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      const candidate = readSidecarRuntime(runtimeCandidates);
      if (!candidate) continue;
      try {
        const healthRes = await fetch(`${candidate.origin}/api/health`, {
          method: 'GET',
          headers: { 'x-sidecar-token': candidate.token },
          signal: AbortSignal.timeout(1500),
        });
        if (!healthRes.ok) continue;
        const health = await healthRes.json().catch(() => null);
        if (!health?.ok) continue;
        const candidatePid = typeof health.pid === 'number' ? health.pid : candidate.pid;
        const isFreshPid = Boolean(oldPid && candidatePid && candidatePid !== oldPid);
        const isFreshStart = typeof health.startedAt === 'number' && health.startedAt >= restartReqAt - 100;
        if (isFreshPid || isFreshStart || !oldPid) {
          return {
            content: [{ type: 'text', text: 'POST /api/system/restart -> 200 (sidecar-restarted)' }],
            structuredContent: {
              status: 200,
              statusText: 'OK',
              bodyText: JSON.stringify({
                ok: true,
                mode: 'sidecar-restarted',
                oldPid,
                newPid: candidatePid ?? null,
                origin: candidate.origin,
              }),
            },
          };
        }
      } catch {
        // Still restarting; continue polling.
      }
    }

    // Fallback: supervisor did not bring external sidecar back within timeout.
    try {
      const fallbackConn = await startEmbeddedSidecar();
      return {
        content: [{ type: 'text', text: 'POST /api/system/restart -> 200 (embedded-fallback)' }],
        structuredContent: {
          status: 200,
          statusText: 'OK',
          bodyText: JSON.stringify({
            ok: true,
            mode: 'embedded-fallback',
            oldPid,
            pid: process.pid,
            origin: fallbackConn.origin,
          }),
        },
      };
    } catch (err) {
      const message = err?.message || '重启 Codex Deck 后台服务失败';
      return {
        isError: true,
        content: [{ type: 'text', text: message }],
        structuredContent: {
          status: 503,
          statusText: 'Service Unavailable',
          bodyText: JSON.stringify({ ok: false, error: message }),
        },
      };
    }
  }

  function handleSystemRestart() {
    if (restartPromise) {
      return restartPromise;
    }
    restartPromise = performSystemRestart().finally(() => {
      restartPromise = null;
    });
    return restartPromise;
  }

  async function proxySidecarApi({ method = 'GET', path = '', body } = {}) {
    if (typeof path !== 'string' || !path.startsWith('/api/') || path.startsWith('//') || path.includes('://')) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Invalid API path: must start with /api/' }],
        structuredContent: {
          status: 400,
          statusText: 'Bad Request',
          bodyText: JSON.stringify({ error: 'Invalid API path' }),
        },
      };
    }

    const upperMethod = String(method || 'GET').toUpperCase();
    const allowedMethods = new Set(['GET', 'POST', 'PATCH', 'DELETE']);
    if (!allowedMethods.has(upperMethod)) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Unsupported method: ${upperMethod}` }],
        structuredContent: {
          status: 405,
          statusText: 'Method Not Allowed',
          bodyText: JSON.stringify({ error: `Unsupported method: ${upperMethod}` }),
        },
      };
    }

    const pathname = path.split('?')[0];
    if (upperMethod === 'GET' && pathname === '/api/mcp-ui/bundle') {
      try {
        const bundle = await readMcpUiBundle();
        return {
          content: [{ type: 'text', text: 'GET /api/mcp-ui/bundle -> 200' }],
          structuredContent: {
            status: 200,
            statusText: 'OK',
            bodyText: JSON.stringify(bundle),
          },
        };
      } catch (err) {
        const message = err?.message || '读取最新 UI 资源失败';
        return {
          isError: true,
          content: [{ type: 'text', text: message }],
          structuredContent: {
            status: 500,
            statusText: 'Internal Server Error',
            bodyText: JSON.stringify({ ok: false, error: message }),
          },
        };
      }
    }

    if (upperMethod === 'POST' && pathname === '/api/system/restart') {
      return handleSystemRestart();
    }

    const doFetch = async (conn) => {
      const headers = { 'x-sidecar-token': conn.token };
      const init = { method: upperMethod, headers };
      if (body !== undefined && upperMethod !== 'GET') {
        headers['Content-Type'] = 'application/json';
        init.body = typeof body === 'string' ? body : JSON.stringify(body);
      }
      const res = await fetch(`${conn.origin}${path}`, init);
      const bodyText = await res.text();
      return {
        content: [{ type: 'text', text: `${upperMethod} ${path} -> ${res.status}` }],
        structuredContent: {
          status: res.status,
          statusText: res.statusText,
          bodyText,
        },
      };
    };

    try {
      if (restartPromise) {
        await restartPromise.catch(() => {});
      }
      const conn = await ensureBackendConnection();
      try {
        return await doFetch(conn);
      } catch (firstErr) {
        // If a restart started concurrently while our fetch failed, wait for it first.
        if (restartPromise) {
          await restartPromise.catch(() => {});
        }
        // Poll runtime.json briefly during transient sidecar restarts before spawning embedded fallback.
        const stepMs = Math.max(0, Number(retryDelayMs) || 0);
        const waitMs = Math.max(0, Number(maxReconnectWaitMs) || 0);
        const deadline = Date.now() + waitMs;
        let lastConn = conn;
        let sameDeadAttempts = 0;

        while (true) {
          const refreshed = readSidecarRuntime(runtimeCandidates);
          if (refreshed) {
            const isDifferent = refreshed.port !== lastConn.port || refreshed.token !== lastConn.token;
            if (isDifferent) {
              try {
                const res = await doFetch(refreshed);
                if (embeddedSidecar && (refreshed.port !== embeddedSidecar.port || refreshed.token !== embeddedSidecar.token)) {
                  await closeEmbeddedSidecar();
                }
                return res;
              } catch {
                lastConn = refreshed;
                sameDeadAttempts = 1;
              }
            } else {
              sameDeadAttempts += 1;
              if (sameDeadAttempts > 1) {
                try {
                  return await doFetch(refreshed);
                } catch {
                  // Still unreachable; bail out if not restarting.
                }
              }
              if (sameDeadAttempts >= 2 && !restartPromise) {
                break;
              }
            }
          }

          if (Date.now() >= deadline) {
            break;
          }
          if (stepMs > 0) {
            await new Promise((r) => setTimeout(r, Math.min(stepMs, Math.max(0, deadline - Date.now()))));
          } else {
            break;
          }
        }

        if (restartPromise) {
          await restartPromise.catch(() => {});
          const postRestart = readSidecarRuntime(runtimeCandidates);
          if (postRestart) {
            return await doFetch(postRestart);
          }
        }

        if (!embeddedSidecar) {
          const fallbackConn = await startEmbeddedSidecar();
          return await doFetch(fallbackConn);
        }
        throw firstErr;
      }
    } catch (err) {
      const message = err?.message || '无法连接 Codex Deck 后台服务';
      return {
        isError: true,
        content: [{ type: 'text', text: message }],
        structuredContent: {
          status: 503,
          statusText: 'Service Unavailable',
          bodyText: JSON.stringify({ error: message }),
        },
      };
    }
  }

  async function handleRequest(msg) {
    const { method, params } = msg || {};

    switch (method) {
      case 'initialize':
        return {
          protocolVersion: params?.protocolVersion || '2025-06-18',
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: {
            name: 'codex-deck',
            version: '0.1.0',
          },
        };

      case 'ping':
        return {};

      case 'tools/list':
        return {
          tools: [
            {
              name: 'open_codex_deck',
              title: 'Codex Deck',
              description: 'Open the full-page Codex Deck workspace for direct local Codex CLI threads.',
              inputSchema: {
                type: 'object',
                properties: {},
                additionalProperties: true,
              },
              _meta: {
                ui: {
                  resourceUri: APP_RESOURCE_URI,
                  visibility: ['app'],
                },
                'com.google.antigravity/ui': {
                  entrypoints: [
                    { type: 'global', title: 'Codex Deck' },
                  ],
                },
              },
            },
            {
              name: 'codex_deck_api',
              title: 'Codex Deck API Bridge',
              description: 'App-only bridge forwarding authenticated requests to the local Codex Deck backend.',
              inputSchema: {
                type: 'object',
                properties: {
                  method: { type: 'string' },
                  path: { type: 'string' },
                  body: {},
                },
                required: ['path'],
                additionalProperties: false,
              },
              _meta: {
                ui: {
                  visibility: ['app'],
                },
              },
            },
          ],
        };

      case 'tools/call': {
        const name = params?.name;
        const args = params?.arguments || {};
        if (name === 'open_codex_deck') {
          return {
            content: [{ type: 'text', text: 'Codex Deck ready.' }],
            structuredContent: { ready: true },
          };
        }
        if (name === 'codex_deck_api') {
          return proxySidecarApi(args);
        }
        const err = new Error(`Unknown tool: ${name}`);
        err.rpcCode = -32602;
        throw err;
      }

      case 'resources/list':
        return {
          resources: [
            {
              uri: APP_RESOURCE_URI,
              name: 'Codex Deck',
              description: 'Standalone local Codex CLI workspace UI.',
              mimeType: APP_MIME_TYPE,
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
            },
          ],
        };

      case 'resources/read': {
        const uri = params?.uri;
        if (uri !== APP_RESOURCE_URI) {
          const err = new Error(`Unknown resource URI: ${uri}`);
          err.rpcCode = -32602;
          throw err;
        }
        const html = buildSelfContainedAppHtml({ publicDir });
        return {
          contents: [
            {
              uri: APP_RESOURCE_URI,
              mimeType: APP_MIME_TYPE,
              text: html,
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
            },
          ],
        };
      }

      default: {
        const err = new Error(`Method not found: ${method}`);
        err.rpcCode = -32601;
        throw err;
      }
    }
  }

  async function shutdown() {
    await closeEmbeddedSidecar();
  }

  return {
    handleRequest,
    shutdown,
  };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  return resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
}

if (isDirectRun()) {
  const dataDir = parseDataDirArg();
  const handler = createMcpAppHandler({ dataDir });
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  const writeMsg = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    // Ignore notifications without id (e.g. notifications/initialized)
    if (msg.id === undefined || msg.id === null) {
      return;
    }

    try {
      const result = await handler.handleRequest(msg);
      writeMsg({ jsonrpc: '2.0', id: msg.id, result });
    } catch (err) {
      writeMsg({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: err?.rpcCode || -32603,
          message: err?.message || 'Internal error',
        },
      });
    }
  });

  const cleanExit = async () => {
    await handler.shutdown();
    process.exit(0);
  };
  process.on('SIGINT', () => { void cleanExit(); });
  process.on('SIGTERM', () => { void cleanExit(); });
  process.stdin.on('end', () => { void cleanExit(); });
}
