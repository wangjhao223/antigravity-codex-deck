import { join } from 'node:path';
import { CodexAppServerAdapter } from './codex-app-server.mjs';
import { buildCodexEnv, findCodexBinary, probeCodexVersion } from './codex-env.mjs';
import { CodexExecAdapter } from './codex-exec.mjs';
import { createEvent, mapPermissionMode, PERMISSION_MODES } from './interface.mjs';
import {
  mergeModelCatalogWithBuiltin,
  parseModelCatalogPathFromToml,
  prepareRuntimeModelCatalogOverlay,
  resolveBaseModelSlug,
} from './model-catalog-sync.mjs';

export {
  buildCodexEnv,
  CodexAppServerAdapter,
  CodexExecAdapter,
  createEvent,
  findCodexBinary,
  mapPermissionMode,
  mergeModelCatalogWithBuiltin,
  parseModelCatalogPathFromToml,
  PERMISSION_MODES,
  prepareRuntimeModelCatalogOverlay,
  probeCodexVersion,
  resolveBaseModelSlug,
};

/**
 * Create a unified Codex provider that prefers `codex app-server` and automatically
 * degrades to `codex exec` when `app-server` initialization fails while the binary works.
 *
 * @param {object} [options]
 * @param {Record<string, string | undefined>} [options.env]
 * @param {string | null} [options.binPath]
 * @param {string | null} [options.dataDir]
 * @param {number} [options.rpcTimeoutMs]
 * @param {number} [options.initTimeoutMs]
 * @param {CodexAppServerAdapter} [options.appAdapter]
 * @param {CodexExecAdapter} [options.execAdapter]
 */
export function createCodexProvider({
  env = process.env,
  binPath,
  dataDir = null,
  rpcTimeoutMs,
  initTimeoutMs,
  appAdapter: customAppAdapter,
  execAdapter: customExecAdapter,
} = {}) {
  let resolvedBin = binPath ?? null;
  let lastSearched = [];
  let appAdapter = customAppAdapter ?? null;
  let execAdapter = customExecAdapter ?? null;
  let degradedToExec = false;
  let appServerInitialized = false;
  let verifiedByRpc = false;
  let selectPromise = null;
  let shuttingDown = false;
  let globalNotificationHandler = null;

  const resolveCodexHome = () => {
    if (env.CODEX_HOME) {
      return env.CODEX_HOME;
    }
    if (env.HOME) {
      return join(env.HOME, '.codex');
    }
    return null;
  };

  const resolveBinary = () => {
    if (resolvedBin) {
      return resolvedBin;
    }
    if (binPath !== undefined) {
      return binPath;
    }
    const discovery = findCodexBinary(env);
    lastSearched = discovery.searched;
    resolvedBin = discovery.binPath;
    return resolvedBin;
  };

  const getAppAdapter = () => {
    if (!appAdapter) {
      appAdapter = new CodexAppServerAdapter({
        binPath: resolveBinary(),
        env,
        ...(dataDir ? { dataDir } : {}),
        ...(rpcTimeoutMs !== undefined ? { rpcTimeoutMs } : {}),
        ...(initTimeoutMs !== undefined ? { initTimeoutMs } : {}),
      });
    }
    if (globalNotificationHandler && typeof appAdapter.setGlobalNotificationHandler === 'function') {
      appAdapter.setGlobalNotificationHandler(globalNotificationHandler);
    }
    return appAdapter;
  };

  const getExecAdapter = () => {
    if (!execAdapter) {
      execAdapter = new CodexExecAdapter({
        binPath: resolveBinary(),
        env,
      });
    }
    return execAdapter;
  };

  const selectAdapter = async () => {
    if (shuttingDown) {
      throw new Error('Codex provider is shutting down');
    }
    if (degradedToExec) {
      return getExecAdapter();
    }

    const bin = resolveBinary();
    if (!bin && !customAppAdapter) {
      const err = new Error('Codex CLI binary not found');
      err.code = 'CODEX_NOT_FOUND';
      throw err;
    }

    if (appServerInitialized) {
      return getAppAdapter();
    }

    if (!selectPromise) {
      selectPromise = (async () => {
        const primary = getAppAdapter();
        try {
          await primary.ensureReady();
          appServerInitialized = true;
          return primary;
        } catch (err) {
          const probe = await probeCodexVersion(bin, env);
          if (probe.ok) {
            await primary.shutdown().catch(() => {});
            degradedToExec = true;
            return getExecAdapter();
          }
          throw err;
        } finally {
          selectPromise = null;
        }
      })();
    }

    return selectPromise;
  };

  const getActiveAdapter = () => {
    if (degradedToExec) {
      return getExecAdapter();
    }
    if (appAdapter) {
      return appAdapter;
    }
    return null;
  };

  return {
    id: 'codex',

    get mode() {
      if (degradedToExec) {
        return 'exec-fallback';
      }
      return resolveBinary() || customAppAdapter ? 'app-server' : 'unavailable';
    },

    async getStatus() {
      const bin = resolveBinary();
      if (!bin && !customAppAdapter) {
        return {
          available: false,
          mode: 'unavailable',
          binPath: null,
          version: null,
          codexHome: resolveCodexHome(),
          needsLogin: false,
          supportsApprovals: false,
          supportsSteer: false,
          error: 'Codex CLI binary not found in PATH or standard installation paths',
          searched: lastSearched,
        };
      }

      try {
        const adapter = await selectAdapter();
        const status = await adapter.getStatus();
        if (status.available && !degradedToExec) {
          verifiedByRpc = true;
          return status;
        }
        if (!status.available && !degradedToExec && !verifiedByRpc) {
          const probe = await probeCodexVersion(bin, env);
          if (probe.ok) {
            await getAppAdapter().shutdown().catch(() => {});
            degradedToExec = true;
            return getExecAdapter().getStatus();
          }
        }
        return status;
      } catch (err) {
        const probe = bin ? await probeCodexVersion(bin, env) : { ok: false, version: null, error: null };
        if (probe.ok) {
          degradedToExec = true;
          return getExecAdapter().getStatus();
        }
        return {
          available: false,
          mode: 'unavailable',
          binPath: bin,
          version: probe.version,
          codexHome: resolveCodexHome(),
          needsLogin: false,
          supportsApprovals: false,
          supportsSteer: false,
          error: err?.message || probe.error || 'Codex CLI unavailable',
        };
      }
    },

    async listModels() {
      const bin = resolveBinary();
      if (!bin && !customAppAdapter) {
        return [];
      }
      try {
        const adapter = await selectAdapter();
        const models = await adapter.listModels();
        if (!degradedToExec) {
          verifiedByRpc = true;
        }
        return models;
      } catch {
        return [];
      }
    },

    setGlobalNotificationHandler(fn) {
      globalNotificationHandler = typeof fn === 'function' ? fn : null;
      if (appAdapter && typeof appAdapter.setGlobalNotificationHandler === 'function') {
        appAdapter.setGlobalNotificationHandler(globalNotificationHandler);
      }
    },

    async readCliSettings() {
      const bin = resolveBinary();
      if (!bin && !customAppAdapter) {
        return { config: null, permissionProfiles: [], experimentalFeatures: [] };
      }
      try {
        const adapter = await selectAdapter();
        if (typeof adapter.readCliSettings === 'function') {
          return await adapter.readCliSettings();
        }
        return { config: null, permissionProfiles: [], experimentalFeatures: [] };
      } catch {
        return { config: null, permissionProfiles: [], experimentalFeatures: [] };
      }
    },

    async setExperimentalFeature(name, enabled) {
      const adapter = await selectAdapter();
      if (typeof adapter.setExperimentalFeature !== 'function') {
        const err = new Error('当前兼容模式不支持动态切换实验特性');
        err.statusCode = 501;
        err.code = 'UNSUPPORTED';
        throw err;
      }
      return adapter.setExperimentalFeature(name, enabled);
    },

    async ensureProviderThread(params) {
      const adapter = await selectAdapter();
      if (typeof adapter.ensureProviderThread !== 'function') {
        const err = new Error('当前兼容模式不支持预创建会话线程');
        err.statusCode = 501;
        err.code = 'UNSUPPORTED';
        throw err;
      }
      return adapter.ensureProviderThread(params);
    },

    async getThreadGoal(params) {
      const bin = resolveBinary();
      if (!bin && !customAppAdapter) return null;
      try {
        const adapter = await selectAdapter();
        if (typeof adapter.getThreadGoal === 'function') {
          return await adapter.getThreadGoal(params);
        }
        return null;
      } catch {
        return null;
      }
    },

    async setThreadGoal(params) {
      const adapter = await selectAdapter();
      if (typeof adapter.setThreadGoal !== 'function') {
        const err = new Error('当前兼容模式不支持持续目标模式 (Goals)');
        err.statusCode = 501;
        err.code = 'UNSUPPORTED';
        throw err;
      }
      return adapter.setThreadGoal(params);
    },

    async clearThreadGoal(params) {
      const adapter = await selectAdapter();
      if (typeof adapter.clearThreadGoal !== 'function') {
        const err = new Error('当前兼容模式不支持持续目标模式 (Goals)');
        err.statusCode = 501;
        err.code = 'UNSUPPORTED';
        throw err;
      }
      return adapter.clearThreadGoal(params);
    },

    async listSkills(params) {
      const bin = resolveBinary();
      if (!bin && !customAppAdapter) return [];
      try {
        const adapter = await selectAdapter();
        if (typeof adapter.listSkills === 'function') {
          return await adapter.listSkills(params);
        }
        return [];
      } catch {
        return [];
      }
    },

    async listPlugins() {
      const bin = resolveBinary();
      if (!bin && !customAppAdapter) return [];
      try {
        const adapter = await selectAdapter();
        if (typeof adapter.listPlugins === 'function') {
          return await adapter.listPlugins();
        }
        return [];
      } catch {
        return [];
      }
    },

    async listMcpServers(params) {
      const bin = resolveBinary();
      if (!bin && !customAppAdapter) return [];
      try {
        const adapter = await selectAdapter();
        if (typeof adapter.listMcpServers === 'function') {
          return await adapter.listMcpServers(params);
        }
        return [];
      } catch {
        return [];
      }
    },

    async compactThread(params) {
      const adapter = getActiveAdapter() ?? (await selectAdapter());
      if (typeof adapter.compactThread !== 'function') {
        const err = new Error('当前兼容模式不支持 /compact 上下文压缩');
        err.statusCode = 501;
        err.code = 'UNSUPPORTED';
        throw err;
      }
      return adapter.compactThread(params);
    },

    async revertThread(params) {
      const adapter = getActiveAdapter() ?? (await selectAdapter());
      if (typeof adapter.revertThread !== 'function') {
        const err = new Error('当前兼容模式不支持对话回退撤销');
        err.statusCode = 501;
        err.code = 'UNSUPPORTED';
        throw err;
      }
      return adapter.revertThread(params);
    },

    async forkThread(params) {
      const adapter = getActiveAdapter() ?? (await selectAdapter());
      if (typeof adapter.forkThread !== 'function') {
        const err = new Error('当前兼容模式不支持持久化分支');
        err.statusCode = 501;
        err.code = 'UNSUPPORTED';
        throw err;
      }
      return adapter.forkThread(params);
    },

    async fuzzyFileSearch(params) {
      const bin = resolveBinary();
      if (!bin && !customAppAdapter) return [];
      try {
        const adapter = await selectAdapter();
        if (typeof adapter.fuzzyFileSearch === 'function') {
          return await adapter.fuzzyFileSearch(params);
        }
        return [];
      } catch {
        return [];
      }
    },

    async startSideTurn(params) {
      const adapter = await selectAdapter();
      if (typeof adapter.startSideTurn !== 'function') {
        const err = new Error('当前兼容模式不支持原生侧边聊天');
        err.statusCode = 501;
        err.code = 'UNSUPPORTED';
        throw err;
      }
      return adapter.startSideTurn(params);
    },

    async abortSideTurn(params) {
      const adapter = getActiveAdapter();
      if (!adapter || typeof adapter.abortSideTurn !== 'function') return { ok: false };
      return adapter.abortSideTurn(params);
    },

    async closeSideThread(params) {
      const adapter = getActiveAdapter();
      if (!adapter || typeof adapter.closeSideThread !== 'function') return { ok: true };
      return adapter.closeSideThread(params);
    },

    async readExternalThread(params) {
      const adapter = await selectAdapter();
      if (typeof adapter.readExternalThread !== 'function') {
        const err = new Error('当前驱动不支持读取子代理详情');
        err.statusCode = 501;
        err.code = 'UNSUPPORTED';
        throw err;
      }
      return adapter.readExternalThread(params);
    },

    async startTurn(params) {
      const adapter = await selectAdapter();
      const res = await adapter.startTurn(params);
      if (!degradedToExec) {
        verifiedByRpc = true;
      }
      return res;
    },

    async steerTurn(params) {
      const adapter = getActiveAdapter() ?? (await selectAdapter());
      return adapter.steerTurn(params);
    },

    async abortTurn(params) {
      const adapter = getActiveAdapter();
      if (!adapter) {
        return { ok: false };
      }
      return adapter.abortTurn(params);
    },

    async respondApproval(approvalId, decision, responsePayload = null) {
      const adapter = getActiveAdapter();
      if (!adapter) {
        return false;
      }
      return adapter.respondApproval(approvalId, decision, responsePayload);
    },

    async shutdown() {
      shuttingDown = true;
      await Promise.allSettled([
        appAdapter ? appAdapter.shutdown() : Promise.resolve(),
        execAdapter ? execAdapter.shutdown() : Promise.resolve(),
      ]);
    },

    async restart() {
      const prevApp = appAdapter;
      const prevExec = execAdapter;
      if (!customAppAdapter) {
        appAdapter = null;
      }
      if (!customExecAdapter) {
        execAdapter = null;
      }
      await Promise.allSettled([
        prevApp ? prevApp.shutdown() : Promise.resolve(),
        prevExec ? prevExec.shutdown() : Promise.resolve(),
      ]);
      degradedToExec = false;
      appServerInitialized = false;
      verifiedByRpc = false;
      selectPromise = null;
      shuttingDown = false;
      if (binPath === undefined) {
        resolvedBin = null;
      }
      return this.getStatus();
    },
  };
}
