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
      var isFileUri = /^file:\/\//i.test(raw);
      var normalized = raw.replace(/\\/g, '/').replace(/^([A-Za-z]:)/, '/$1');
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
