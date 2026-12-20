import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore, getDefaultDataDir } from './server/store.mjs';
import { createEventBus } from './server/sse.mjs';
import { createOrchestrator } from './server/orchestrator.mjs';
import { startHttpServer } from './server/http.mjs';
import { createCodexProvider } from './providers/index.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

function isDirectExecution() {
  if (!process.argv[1]) return false;
  const normalizePath = (p) => {
    let resolved = p;
    try {
      resolved = realpathSync(p);
    } catch {
      // Keep original path if symlink resolution fails.
    }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalizePath(fileURLToPath(import.meta.url)) === normalizePath(process.argv[1]);
}

/**
 * Bootstrap and start the Codex Deck sidecar process.
 * @param {{ env?: NodeJS.ProcessEnv, allowProcessRestart?: boolean }} [options]
 */
export async function startSidecar({ env = process.env, allowProcessRestart = true } = {}) {
  const portRaw = env.ANTIGRAVITY_SIDECAR_WEB_PORT || env.CODEX_DECK_PORT || '0';
  const configuredPort = Number(portRaw);
  const token = env.ANTIGRAVITY_SIDECAR_UI_TOKEN || env.CODEX_DECK_TOKEN || '';

  if (!token) {
    console.warn('[codex-deck] Warning: no sidecar UI token configured; /api/* requests will return 401.');
  }

  const dataDir = getDefaultDataDir(env);
  const store = createStore({ dataDir });
  const bus = createEventBus();
  const provider = createCodexProvider({ env, dataDir });
  const orchestrator = createOrchestrator({ store, bus, provider, dataDir });
  const publicDir = join(__dirname, 'public');

  let shuttingDown = false;
  let shutdownRef = async () => {};

  const { server, port, origin, close } = await startHttpServer({
    orchestrator,
    bus,
    publicDir,
    port: configuredPort,
    token,
    env,
    onRestart: allowProcessRestart ? () => shutdownRef({ exitCode: 1 }) : undefined,
  });

  const runtimeInfoPath = join(dataDir, 'runtime.json');
  const writeRuntimeInfo = () => {
    try {
      mkdirSync(dataDir, { recursive: true });
      const tmpPath = `${runtimeInfoPath}.${process.pid}.tmp`;
      const payload = JSON.stringify({
        port,
        token,
        origin,
        pid: process.pid,
        startedAt: Date.now(),
      }, null, 2);
      writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      try { chmodSync(tmpPath, 0o600); } catch {}
      renameSync(tmpPath, runtimeInfoPath);
    } catch {
      // Non-fatal if runtime metadata cannot be written.
    }
  };
  const cleanupRuntimeInfo = () => {
    try {
      const existing = JSON.parse(readFileSync(runtimeInfoPath, 'utf8'));
      if (existing?.pid === process.pid) {
        unlinkSync(runtimeInfoPath);
      }
    } catch {
      // Ignore missing or already-replaced runtime metadata.
    }
  };
  writeRuntimeInfo();

  const shutdown = async ({ exitCode = 0 } = {}) => {
    if (shuttingDown) return;
    shuttingDown = true;

    const forceExitTimer = setTimeout(() => {
      process.exit(exitCode);
    }, 5000);
    forceExitTimer.unref();

    cleanupRuntimeInfo();
    try {
      await close();
    } catch {
      // Ignore HTTP server close errors during shutdown.
    }
    try {
      await orchestrator.shutdown();
    } catch {
      // Ignore orchestrator teardown errors during shutdown.
    }
    clearTimeout(forceExitTimer);
    process.exit(exitCode);
  };
  shutdownRef = shutdown;

  return {
    server,
    port,
    origin,
    orchestrator,
    bus,
    store,
    provider,
    close,
    shutdown,
  };
}

if (isDirectExecution()) {
  const runtime = await startSidecar();
  console.log(`[codex-deck] Sidecar listening at ${runtime.origin}`);
  process.on('SIGINT', () => {
    void runtime.shutdown();
  });
  process.on('SIGTERM', () => {
    void runtime.shutdown();
  });
}
