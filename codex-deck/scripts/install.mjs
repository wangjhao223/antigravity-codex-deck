import { cpSync, existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, '..');

const RUNTIME_ENTRIES = [
  'plugin.json',
  'mcp_config.json',
  'README.md',
  'assets',
  'mcp',
  join('sidecars', 'codex-deck'),
];

const REQUIRED_SOURCE_FILES = [
  'plugin.json',
  'mcp_config.json',
  'README.md',
  join('assets', 'logo.svg'),
  join('mcp', 'server.mjs'),
  join('sidecars', 'codex-deck', 'sidecar.json'),
  join('sidecars', 'codex-deck', 'main.mjs'),
];

export function getDefaultTargetDir(home = homedir()) {
  return join(home, '.gemini', 'config', 'plugins', 'codex-deck');
}

export function getDefaultDataDir(env = process.env, home = homedir()) {
  return join(env.ANTIGRAVITY_APP_DATA_DIR || join(home, '.gemini', 'antigravity'), 'plugin_data', 'codex-deck');
}

export function parseArgs(argv = process.argv.slice(2)) {
  let uninstall = false;
  let help = false;
  let targetDir = getDefaultTargetDir();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--uninstall') {
      uninstall = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--target') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing path argument for --target');
      }
      targetDir = resolve(next);
      i++;
    } else if (arg.startsWith('--target=')) {
      const value = arg.slice('--target='.length);
      if (!value) {
        throw new Error('Missing path argument for --target=');
      }
      targetDir = resolve(value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { uninstall, help, targetDir };
}

function assertSafeTargetDir(targetDir, repoRoot = REPO_ROOT) {
  const resolved = resolve(targetDir);
  const home = resolve(homedir());
  const forbidden = new Set([
    '/',
    resolve('/'),
    home,
    resolve(repoRoot),
    join(home, '.gemini'),
    join(home, '.gemini', 'config'),
    join(home, '.gemini', 'config', 'plugins'),
    join(home, '.gemini', 'antigravity'),
  ]);
  if (forbidden.has(resolved)) {
    throw new Error(`Refusing unsafe target directory: ${resolved}`);
  }
}

export function installPlugin({ repoRoot = REPO_ROOT, targetDir = getDefaultTargetDir() } = {}) {
  assertSafeTargetDir(targetDir, repoRoot);

  for (const rel of REQUIRED_SOURCE_FILES) {
    const full = join(repoRoot, rel);
    if (!existsSync(full)) {
      throw new Error(`Missing required runtime file: ${full}`);
    }
  }

  if (existsSync(targetDir)) {
    rmSync(targetDir, { recursive: true, force: true });
  }
  mkdirSync(targetDir, { recursive: true });

  for (const rel of RUNTIME_ENTRIES) {
    const src = join(repoRoot, rel);
    const dest = join(targetDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest, {
      recursive: true,
      force: true,
      filter: (sourcePath) => basename(sourcePath) !== '.DS_Store',
    });
  }

  return { targetDir, copied: [...RUNTIME_ENTRIES] };
}

export function uninstallPlugin({ targetDir = getDefaultTargetDir(), env = process.env } = {}) {
  assertSafeTargetDir(targetDir);
  const existed = existsSync(targetDir);
  if (existed) {
    rmSync(targetDir, { recursive: true, force: true });
  }
  return {
    targetDir,
    removed: existed,
    dataDir: getDefaultDataDir(env),
  };
}

function printHelp() {
  console.log([
    'Codex Deck plugin installer',
    '',
    'Usage:',
    '  node scripts/install.mjs [--target <path>]',
    '  node scripts/install.mjs --uninstall [--target <path>]',
    '',
    'Options:',
    `  --target <path>   Override target plugin directory (default: ${getDefaultTargetDir()})`,
    '  --uninstall       Remove installed plugin files from the target directory',
    '  -h, --help        Show this help message',
  ].join('\n'));
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return fileURLToPath(import.meta.url) === process.argv[1];
  }
}

if (isDirectExecution()) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }

    if (opts.uninstall) {
      const res = uninstallPlugin({ targetDir: opts.targetDir });
      if (res.removed) {
        console.log(`[codex-deck] 已移除插件目录: ${res.targetDir}`);
      } else {
        console.log(`[codex-deck] 未检测到已安装目录: ${res.targetDir}`);
      }
      console.log(`[codex-deck] 持久化数据目录未自动删除（如需彻底清理可手动删除）: ${res.dataDir}`);
    } else {
      const res = installPlugin({ targetDir: opts.targetDir });
      console.log(`[codex-deck] 已同步运行时文件到: ${res.targetDir}`);
      console.log('[codex-deck] 下一步: 打开 Antigravity -> Plugins 页面启用 "Codex Deck"，然后在右侧辅助栏打开使用。');
    }
  } catch (err) {
    console.error(`[codex-deck] 安装脚本失败: ${err.message}`);
    process.exit(1);
  }
}
