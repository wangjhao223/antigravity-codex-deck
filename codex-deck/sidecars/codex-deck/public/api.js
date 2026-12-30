((global) => {
  'use strict';

  function resolveSidecarToken() {
    const injected =
      typeof global.__ANTIGRAVITY_SIDECAR_CONFIG__ === 'object'
      && global.__ANTIGRAVITY_SIDECAR_CONFIG__ !== null
        ? global.__ANTIGRAVITY_SIDECAR_CONFIG__
        : null;
    if (injected && typeof injected.token === 'string' && injected.token) {
      return injected.token;
    }
    const rawSearch =
      typeof global.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string'
      && global.__ANTIGRAVITY_SIDECAR_SEARCH__
        ? global.__ANTIGRAVITY_SIDECAR_SEARCH__
        : (global.location?.search || '');
    const search = rawSearch && !rawSearch.startsWith('?') ? `?${rawSearch}` : rawSearch;
    try {
      return new URLSearchParams(search).get('token') || '';
    } catch {
      return '';
    }
  }

  function getSidecarToken() {
    return resolveSidecarToken();
  }

  function resolveSidecarOrigin() {
    const injected =
      typeof global.__ANTIGRAVITY_SIDECAR_CONFIG__ === 'object'
      && global.__ANTIGRAVITY_SIDECAR_CONFIG__ !== null
        ? global.__ANTIGRAVITY_SIDECAR_CONFIG__
        : null;
    const rawOrigin = injected?.origin || injected?.baseUrl || '';
    if (typeof rawOrigin === 'string' && /^https?:\/\//i.test(rawOrigin.trim())) {
      return rawOrigin.trim().replace(/\/+$/, '');
    }
    return '';
  }

  function hostFetch(url, options = {}) {
    const sidecarFetch = global.sidecar && typeof global.sidecar.fetch === 'function'
      ? global.sidecar.fetch.bind(global.sidecar)
      : null;
    if (sidecarFetch) {
      return sidecarFetch(url, options);
    }
    let resolvedUrl = String(url || '');
    if (resolvedUrl.startsWith('/')) {
      const origin = resolveSidecarOrigin();
      if (origin) {
        resolvedUrl = `${origin}${resolvedUrl}`;
      } else {
        const proto = String(global.location?.protocol || '').toLowerCase();
        if (proto !== 'http:' && proto !== 'https:') {
          return Promise.reject(
            new Error('MCP 桥接未就绪（旧版 MCP 服务进程尚未重载，请在 MCP Servers 设置中刷新 codex-deck_deck 或重启 Antigravity）')
          );
        }
      }
    }
    const headers = new Headers(options.headers || {});
    const token = resolveSidecarToken();
    if (token && !headers.has('x-sidecar-token')) {
      headers.set('x-sidecar-token', token);
    }
    return fetch(resolvedUrl, { ...options, headers });
  }

  class ApiError extends Error {
    /**
     * @param {string} message
     * @param {{ status?: number, code?: string, payload?: unknown }} [meta]
     */
    constructor(message, { status = 0, code = '', payload = null } = {}) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.code = code;
      this.payload = payload;
    }
  }

  /**
   * Perform an authenticated JSON request against the local sidecar API.
   * @param {string} path
   * @param {{ method?: string, body?: unknown }} [options]
   */
  async function request(path, { method = 'GET', body } = {}) {
    const headers = {};
    const token = resolveSidecarToken();
    if (token) {
      headers['x-sidecar-token'] = token;
    }
    const init = {
      method,
      headers,
      cache: 'no-store',
    };

    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    let res;
    try {
      res = await hostFetch(path, init);
    } catch (err) {
      throw new ApiError(err?.message || '网络连接失败', { status: 0, code: 'NETWORK_ERROR' });
    }

    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { error: text };
      }
    }

    if (!res.ok) {
      const message = (data && typeof data.error === 'string' && data.error)
        || res.statusText
        || `HTTP ${res.status}`;
      throw new ApiError(message, {
        status: res.status,
        code: (data && typeof data.code === 'string') ? data.code : '',
        payload: data,
      });
    }

    return data;
  }

  const api = {
    getHealth() {
      return request('/api/health');
    },

    restartSystem() {
      return request('/api/system/restart', {
        method: 'POST',
      });
    },

    openExternalUrl(url) {
      return request('/api/system/open-url', {
        method: 'POST',
        body: { url },
      });
    },

    getMcpUiBundle() {
      return request('/api/mcp-ui/bundle');
    },

    bootstrap() {
      return request('/api/bootstrap');
    },

    browseDirectory(dirPath = '', showHidden = false) {
      const params = new URLSearchParams();
      if (dirPath) params.set('path', dirPath);
      if (showHidden) params.set('showHidden', '1');
      const qs = params.toString();
      return request(qs ? `/api/fs/browse?${qs}` : '/api/fs/browse');
    },

    pickDirectory(initialPath = '') {
      return request('/api/fs/pick-directory', {
        method: 'POST',
        body: initialPath ? { initialPath } : {},
      });
    },

    addProject({ rootPath, name }) {
      return request('/api/projects', {
        method: 'POST',
        body: name ? { rootPath, name } : { rootPath },
      });
    },

    removeProject(id) {
      return request(`/api/projects/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
    },

    createThread(payload) {
      return request('/api/threads', {
        method: 'POST',
        body: payload,
      });
    },

    getThread(id) {
      return request(`/api/threads/${encodeURIComponent(id)}`);
    },

    updateThread(id, patch) {
      return request(`/api/threads/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: patch,
      });
    },

    deleteThread(id, removeWorktree = false) {
      const flag = removeWorktree ? 'true' : 'false';
      return request(`/api/threads/${encodeURIComponent(id)}?removeWorktree=${flag}`, {
        method: 'DELETE',
      });
    },

    startTurn(threadId, prompt, skills, attachments, options) {
      const body = { prompt };
      if (Array.isArray(skills) && skills.length > 0) body.skills = skills;
      if (Array.isArray(attachments) && attachments.length > 0) body.attachments = attachments;
      if (options && typeof options === 'object') {
        if (options.serviceTier !== undefined) body.serviceTier = options.serviceTier;
        if (options.approvalsReviewer !== undefined) body.approvalsReviewer = options.approvalsReviewer;
      }
      return request(`/api/threads/${encodeURIComponent(threadId)}/turns`, {
        method: 'POST',
        body,
      });
    },

    getCliSettings() {
      return request('/api/cli-settings');
    },

    setExperimentalFeature(name, enabled) {
      return request('/api/cli-settings/feature', {
        method: 'POST',
        body: { name, enabled },
      });
    },

    getThreadGoal(threadId) {
      return request(`/api/threads/${encodeURIComponent(threadId)}/goal`);
    },

    setThreadGoal(threadId, payload = {}) {
      return request(`/api/threads/${encodeURIComponent(threadId)}/goal`, {
        method: 'POST',
        body: payload,
      });
    },

    clearThreadGoal(threadId) {
      return request(`/api/threads/${encodeURIComponent(threadId)}/goal`, {
        method: 'DELETE',
      });
    },

    pickFiles(initialPath = '') {
      return request('/api/fs/pick-files', {
        method: 'POST',
        body: { initialPath },
      });
    },

    uploadFile({ name, base64, mimeType = '' }) {
      return request('/api/uploads', {
        method: 'POST',
        body: { name, base64, mimeType },
      });
    },

    searchFiles(root, query = '') {
      const params = new URLSearchParams();
      if (root) params.set('root', root);
      if (query) params.set('q', query);
      return request(`/api/fs/search?${params.toString()}`);
    },

    getSideChat(threadId, sideChatId = '') {
      const key = threadId || '__draft__';
      const qs = sideChatId ? `?sideChatId=${encodeURIComponent(sideChatId)}` : '';
      return request(`/api/threads/${encodeURIComponent(key)}/side-chat${qs}`);
    },

    createSideChatSession(threadId, payload = {}) {
      const key = threadId || '__draft__';
      return request(`/api/threads/${encodeURIComponent(key)}/side-chat/sessions`, {
        method: 'POST',
        body: payload && typeof payload === 'object' ? payload : {},
      });
    },

    updateSideChatSession(threadId, sideChatId, patch = {}) {
      const key = threadId || '__draft__';
      return request(`/api/threads/${encodeURIComponent(key)}/side-chat/sessions/${encodeURIComponent(sideChatId)}`, {
        method: 'PATCH',
        body: patch && typeof patch === 'object' ? patch : {},
      });
    },

    deleteSideChatSession(threadId, sideChatId) {
      const key = threadId || '__draft__';
      return request(`/api/threads/${encodeURIComponent(key)}/side-chat/sessions/${encodeURIComponent(sideChatId)}`, {
        method: 'DELETE',
      });
    },

    startSideChatTurn(threadId, { sideChatId = '', prompt, attachments = [], cwd = '', model = 'default', reasoningEffort = '' } = {}) {
      const key = threadId || '__draft__';
      return request(`/api/threads/${encodeURIComponent(key)}/side-chat/turns`, {
        method: 'POST',
        body: {
          ...(sideChatId ? { sideChatId } : {}),
          prompt,
          attachments,
          cwd,
          model,
          reasoningEffort,
        },
      });
    },

    abortSideChat(threadId, sideChatId = '') {
      const key = threadId || '__draft__';
      return request(`/api/threads/${encodeURIComponent(key)}/side-chat/abort`, {
        method: 'POST',
        body: sideChatId ? { sideChatId } : {},
      });
    },

    abortSideChatTurn(threadId, sideChatId = '') {
      return this.abortSideChat(threadId, sideChatId);
    },

    resetSideChat(threadId, sideChatId = '') {
      const key = threadId || '__draft__';
      return request(`/api/threads/${encodeURIComponent(key)}/side-chat/reset`, {
        method: 'POST',
        body: sideChatId ? { sideChatId } : {},
      });
    },

    getSubagentDetail(agentThreadId) {
      return request(`/api/subagents/${encodeURIComponent(agentThreadId)}`);
    },

    listSkills(cwd = '', forceReload = false) {
      const params = new URLSearchParams();
      if (cwd) params.set('cwd', cwd);
      if (forceReload) params.set('forceReload', '1');
      const qs = params.toString();
      return request(qs ? `/api/skills?${qs}` : '/api/skills');
    },

    listCommands(cwd = '', forceReload = false) {
      const params = new URLSearchParams();
      if (cwd) params.set('cwd', cwd);
      if (forceReload) params.set('forceReload', '1');
      const qs = params.toString();
      return request(qs ? `/api/commands?${qs}` : '/api/commands');
    },

    listPlugins() {
      return request('/api/plugins');
    },

    listMcpServers(threadId = '') {
      const qs = threadId ? `?threadId=${encodeURIComponent(threadId)}` : '';
      return request(`/api/mcp-servers${qs}`);
    },

    compactThread(threadId) {
      return request(`/api/threads/${encodeURIComponent(threadId)}/compact`, {
        method: 'POST',
      });
    },

    revertThread(threadId, { turnId = null, steps = 1 } = {}) {
      return request(`/api/threads/${encodeURIComponent(threadId)}/revert`, {
        method: 'POST',
        body: {
          ...(turnId ? { turnId } : {}),
          ...(steps ? { steps } : {}),
        },
      });
    },

    forkThread(threadId, { turnId = null, title = '' } = {}) {
      return request(`/api/threads/${encodeURIComponent(threadId)}/fork`, {
        method: 'POST',
        body: {
          ...(turnId ? { turnId } : {}),
          ...(title ? { title } : {}),
        },
      });
    },

    startReview(threadId, { instructions = '', baseBranch = '' } = {}) {
      return request(`/api/threads/${encodeURIComponent(threadId)}/review`, {
        method: 'POST',
        body: { instructions, baseBranch },
      });
    },

    steerTurn(threadId, text) {
      return request(`/api/threads/${encodeURIComponent(threadId)}/steer`, {
        method: 'POST',
        body: { text },
      });
    },

    abortTurn(threadId) {
      return request(`/api/threads/${encodeURIComponent(threadId)}/abort`, {
        method: 'POST',
      });
    },

    resolveApproval(approvalId, decision, extraPayload = null) {
      const body =
        extraPayload && typeof extraPayload === 'object'
          ? { decision, ...extraPayload }
          : { decision };
      return request(`/api/approvals/${encodeURIComponent(approvalId)}`, {
        method: 'POST',
        body,
      });
    },

    getThreadDiff(threadId) {
      return request(`/api/threads/${encodeURIComponent(threadId)}/diff`);
    },

    mergeWorktree(threadId, { mode = 'merge', cleanup = false } = {}) {
      return request(`/api/threads/${encodeURIComponent(threadId)}/worktree/merge`, {
        method: 'POST',
        body: { mode, cleanup },
      });
    },

    cleanupWorktree(threadId) {
      return request(`/api/threads/${encodeURIComponent(threadId)}/worktree/cleanup`, {
        method: 'POST',
      });
    },

    readFilePreview({ path, cwd = '', threadId = '' } = {}) {
      const params = new URLSearchParams();
      if (path) params.set('path', path);
      if (cwd) params.set('cwd', cwd);
      if (threadId) params.set('threadId', threadId);
      return request(`/api/files/read?${params.toString()}`);
    },

    getThreadQueue(threadId) {
      return request(`/api/threads/${encodeURIComponent(threadId)}/queue`);
    },

    enqueueTurn(threadId, payload = {}) {
      return request(`/api/threads/${encodeURIComponent(threadId)}/queue`, {
        method: 'POST',
        body: payload,
      });
    },

    removeQueuedTurn(threadId, itemId) {
      return request(`/api/threads/${encodeURIComponent(threadId)}/queue/${encodeURIComponent(itemId)}`, {
        method: 'DELETE',
      });
    },

    steerQueuedTurn(threadId, itemId) {
      return request(`/api/threads/${encodeURIComponent(threadId)}/queue/${encodeURIComponent(itemId)}/steer`, {
        method: 'POST',
      });
    },
  };

  /**
   * Parse incremental SSE chunks and dispatch completed frames.
   */
  function createSseParser(onFrame) {
    let buffer = '';
    let eventName = 'message';
    let dataLines = [];

    const flushFrame = () => {
      if (dataLines.length === 0) {
        eventName = 'message';
        return;
      }
      const rawData = dataLines.join('\n');
      const name = eventName || 'message';
      eventName = 'message';
      dataLines = [];
      onFrame(name, rawData);
    };

    const processLine = (line) => {
      if (line === '') {
        flushFrame();
        return;
      }
      if (line.startsWith(':')) {
        return;
      }
      const sepIdx = line.indexOf(':');
      const field = sepIdx === -1 ? line : line.slice(0, sepIdx);
      let value = sepIdx === -1 ? '' : line.slice(sepIdx + 1);
      if (value.startsWith(' ')) {
        value = value.slice(1);
      }
      if (field === 'event') {
        eventName = value || 'message';
      } else if (field === 'data') {
        dataLines.push(value);
      }
    };

    return {
      feed(chunk) {
        buffer += chunk.replace(/\r\n?/g, '\n');
        let nlIdx = buffer.indexOf('\n');
        while (nlIdx !== -1) {
          const line = buffer.slice(0, nlIdx);
          buffer = buffer.slice(nlIdx + 1);
          processLine(line);
          nlIdx = buffer.indexOf('\n');
        }
      },
      finish() {
        if (buffer.length > 0) {
          processLine(buffer);
          buffer = '';
        }
        flushFrame();
      },
    };
  }

  /**
   * Connect to `/api/events` via `window.sidecar.fetch` streaming (works in SafeContentFrame
   * blob:, plugin:, remote gateway, and http: origins) with exponential backoff & resync.
   * When hosted inside an MCP App (`window.sidecar.isMcpApp`), uses incremental cursor polling
   * on `/api/events/poll` so streaming works cleanly over MCP `tools/call`.
   */
  function connectEventStream({ onEvent, onStatusChange, onReconnect }) {
    if (global.sidecar && global.sidecar.isMcpApp) {
      let closed = false;
      let timerId = null;
      let cursor = 0;
      let connectedOnce = false;
      let errorCount = 0;

      const clearTimer = () => {
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
      };

      const pollOnce = async () => {
        if (closed) return;
        clearTimer();
        try {
          const data = await request(`/api/events/poll?since=${cursor}`);
          if (closed) return;
          const hadErrors = errorCount > 0;
          errorCount = 0;
          const isFirst = !connectedOnce;
          connectedOnce = true;
          onStatusChange?.('connected');
          if (isFirst) {
            onEvent?.('connected', { ts: Date.now() });
          } else if (hadErrors || data?.reset) {
            onReconnect?.();
          }
          const events = Array.isArray(data?.events) ? data.events : [];
          for (const item of events) {
            if (item && item.event) {
              onEvent?.(item.event, item.payload ?? null);
            }
          }
          if (typeof data?.headSeq === 'number' && data.headSeq > cursor) {
            cursor = data.headSeq;
          }
          const nextDelay = events.length > 0 ? 220 : 900;
          timerId = setTimeout(() => {
            timerId = null;
            void pollOnce();
          }, nextDelay);
        } catch {
          if (closed) return;
          errorCount += 1;
          onStatusChange?.('reconnecting', { attempt: errorCount });
          const delayMs = Math.min(8000, 800 * (2 ** Math.min(errorCount - 1, 4)));
          timerId = setTimeout(() => {
            timerId = null;
            void pollOnce();
          }, delayMs);
        }
      };

      onStatusChange?.('connecting');
      void pollOnce();

      return {
        forceReconnect() {
          if (closed) return;
          clearTimer();
          void pollOnce();
        },
        close() {
          closed = true;
          clearTimer();
        },
      };
    }

    let controller = null;
    let timerId = null;
    let closed = false;
    let attempt = 0;
    let connectedOnce = false;
    let needsResync = false;

    const clearTimer = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
    };

    const scheduleReconnect = () => {
      if (closed || timerId !== null) return;
      const baseMs = Math.min(30000, 1000 * (2 ** attempt));
      const jitterMs = Math.floor(Math.random() * 400);
      attempt = Math.min(attempt + 1, 6);
      onStatusChange?.('reconnecting', { attempt, delayMs: baseMs + jitterMs });
      timerId = setTimeout(() => {
        timerId = null;
        void open();
      }, baseMs + jitterMs);
    };

    const handleFrame = (eventName, rawData) => {
      let payload = null;
      if (rawData) {
        try {
          payload = JSON.parse(rawData);
        } catch {
          payload = null;
        }
      }

      if (eventName === 'connected') {
        const isReconnect = connectedOnce || needsResync;
        connectedOnce = true;
        needsResync = false;
        attempt = 0;
        onStatusChange?.('connected');
        onEvent?.(eventName, payload);
        if (isReconnect) {
          onReconnect?.();
        }
        return;
      }

      onEvent?.(eventName, payload);
    };

    const open = async () => {
      if (closed) return;
      clearTimer();
      if (controller) {
        try {
          controller.abort();
        } catch {}
        controller = null;
      }

      const ac = new AbortController();
      controller = ac;
      onStatusChange?.(connectedOnce ? 'reconnecting' : 'connecting');

      try {
        const token = resolveSidecarToken();
        const headers = { Accept: 'text/event-stream' };
        if (token) {
          headers['x-sidecar-token'] = token;
        }
        const url = token ? `/api/events?token=${encodeURIComponent(token)}` : '/api/events';
        const res = await hostFetch(url, {
          method: 'GET',
          headers,
          cache: 'no-store',
          signal: ac.signal,
        });

        if (!res.ok || !res.body || typeof res.body.getReader !== 'function') {
          throw new Error(`SSE HTTP ${res.status}`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        const parser = createSseParser(handleFrame);

        while (!closed && controller === ac) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) {
            parser.feed(decoder.decode(value, { stream: true }));
          }
        }
        parser.feed(decoder.decode());
        parser.finish();

        if (!closed && controller === ac) {
          needsResync = true;
          scheduleReconnect();
        }
      } catch {
        if (closed || controller !== ac) return;
        needsResync = true;
        scheduleReconnect();
      }
    };

    void open();

    return {
      forceReconnect() {
        if (closed) return;
        needsResync = true;
        attempt = 0;
        clearTimer();
        void open();
      },
      close() {
        closed = true;
        clearTimer();
        if (controller) {
          try {
            controller.abort();
          } catch {}
          controller = null;
        }
      },
    };
  }

  global.CodexDeck = Object.assign(global.CodexDeck || {}, {
    ApiError,
    getSidecarToken,
    api,
    connectEventStream,
  });
})(typeof window !== 'undefined' ? window : globalThis);
