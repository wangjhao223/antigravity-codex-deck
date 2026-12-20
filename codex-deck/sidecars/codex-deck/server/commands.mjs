import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, relative, sep } from 'node:path';

/**
 * Parse optional YAML-like frontmatter at the top of a Codex custom prompt markdown file.
 * Supports `description` and `argument-hint` / `argumentHint`.
 * @param {string} raw
 * @returns {{ description: string, argumentHint: string, body: string }}
 */
export function parsePromptFrontmatter(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n');
  let description = '';
  let argumentHint = '';
  let body = text;

  const fmMatch = text.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (fmMatch) {
    const fmBlock = fmMatch[1];
    body = text.slice(fmMatch[0].length);
    for (const line of fmBlock.split('\n')) {
      const m = line.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)\s*$/);
      if (!m) continue;
      const key = m[1].toLowerCase();
      let val = m[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key === 'description') {
        description = val;
      } else if (key === 'argument-hint' || key === 'argumenthint') {
        argumentHint = val;
      }
    }
  }

  const trimmedBody = body.trim();
  if (!description && trimmedBody) {
    const firstLine = trimmedBody
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#') && !l.startsWith('```'));
    if (firstLine) {
      description = firstLine.length > 90 ? `${firstLine.slice(0, 89)}…` : firstLine;
    }
  }

  return {
    description,
    argumentHint,
    body: trimmedBody,
  };
}

/**
 * Tokenize raw slash command arguments respecting single and double quotes.
 * @param {string} rawArgs
 * @returns {string[]}
 */
function tokenizeArgs(rawArgs) {
  const tokens = [];
  const input = String(rawArgs || '');
  let cur = '';
  let quote = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\' && i + 1 < input.length && input[i + 1] === quote) {
        cur += input[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) {
    tokens.push(cur);
  }
  return tokens;
}

/**
 * Expand a Codex custom prompt markdown body with arguments ($ARGUMENTS, $1..$9, $KEY from KEY=VAL).
 * @param {string} body
 * @param {string} rawArgs
 * @returns {string}
 */
export function expandPromptTemplate(body, rawArgs = '') {
  const template = String(body || '');
  const trimmedArgs = String(rawArgs || '').trim();
  const tokens = tokenizeArgs(trimmedArgs);

  const named = new Map();
  for (const tok of tokens) {
    const eqIdx = tok.indexOf('=');
    if (eqIdx > 0) {
      const k = tok.slice(0, eqIdx);
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
        named.set(k, tok.slice(eqIdx + 1));
      }
    }
  }

  let usedPlaceholder = false;
  const expanded = template.replace(/\$\$|\$ARGUMENTS|\$([1-9])|\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, posDigit, namedKey) => {
    if (full === '$$') return '$';
    if (full === '$ARGUMENTS') {
      usedPlaceholder = true;
      return trimmedArgs;
    }
    if (posDigit) {
      usedPlaceholder = true;
      const idx = Number(posDigit) - 1;
      return tokens[idx] ?? '';
    }
    if (namedKey && named.has(namedKey)) {
      usedPlaceholder = true;
      return named.get(namedKey);
    }
    return full;
  });

  if (!usedPlaceholder && trimmedArgs) {
    return `${expanded}\n\n${trimmedArgs}`;
  }
  return expanded;
}

function walkPromptMarkdownFiles(rootDir, maxDepth = 3) {
  const results = [];
  if (!rootDir) return results;
  let rootStat;
  try {
    rootStat = statSync(rootDir);
  } catch {
    return results;
  }
  if (!rootStat.isDirectory()) return results;

  const visit = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.name || entry.name.startsWith('.')) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath, depth + 1);
      } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') {
        if (entry.name.toLowerCase() === 'readme.md') continue;
        results.push(fullPath);
      }
    }
  };

  visit(rootDir, 0);
  return results;
}

/**
 * Dynamically scan Codex custom prompt markdown files from project `.codex/prompts` and global `$CODEX_HOME/prompts`.
 * Project prompts take precedence over global prompts with the same name.
 * @param {{ codexHome?: string | null, cwd?: string | null }} [options]
 */
export function listCustomPrompts({ codexHome = null, cwd = null } = {}) {
  const resolvedHome = (codexHome && String(codexHome).trim())
    || (process.env.CODEX_HOME && process.env.CODEX_HOME.trim())
    || join(homedir(), '.codex');

  const scanDirs = [];
  if (cwd && String(cwd).trim()) {
    scanDirs.push({ dir: join(String(cwd).trim(), '.codex', 'prompts'), scope: 'project' });
  }
  if (resolvedHome) {
    scanDirs.push({ dir: join(resolvedHome, 'prompts'), scope: 'user' });
  }

  const byName = new Map();
  for (const { dir, scope } of scanDirs) {
    const files = walkPromptMarkdownFiles(dir);
    for (const filePath of files) {
      const rel = relative(dir, filePath);
      const withoutExt = rel.slice(0, -extname(rel).length);
      const slug = withoutExt.split(sep).filter(Boolean).join(':');
      if (!slug) continue;
      const key = slug.toLowerCase();
      if (byName.has(key)) continue;

      let raw = '';
      try {
        raw = readFileSync(filePath, 'utf8');
      } catch {
        continue;
      }
      const parsed = parsePromptFrontmatter(raw);
      if (!parsed.body) continue;

      const hint = parsed.argumentHint ? ` ${parsed.argumentHint}` : '';
      byName.set(key, {
        name: `prompts:${slug}`,
        shortName: slug,
        usage: `/prompts:${slug}${hint}`,
        desc: parsed.description || basename(filePath),
        argumentHint: parsed.argumentHint,
        body: parsed.body,
        path: filePath,
        scope,
        group: scope === 'project' ? '项目自定义命令 (Prompts)' : '全局自定义命令 (Prompts)',
        acceptsArgs: true,
        isPrompt: true,
      });
    }
  }

  return Array.from(byName.values()).sort((a, b) => a.shortName.localeCompare(b.shortName));
}

/**
 * Capability-aware built-in slash commands supported by Codex Deck.
 * (Codex app-server does not expose a TUI slash-command list RPC, so UI/RPC-mapped built-in
 * actions are filtered dynamically against the active Codex driver capabilities.)
 * @param {{ appServerSupported?: boolean }} [options]
 */
export function getBuiltinCommands({ appServerSupported = true } = {}) {
  const all = [
    { name: 'btw', usage: '/btw <问题>', desc: '在侧边聊天快速追问（继承当前上下文，不污染主对话）', group: '内置命令', acceptsArgs: true, requiresAppServer: true },
    { name: 'side', usage: '/side [问题]', desc: '打开右侧「侧边聊天」面板并可选发送问题', group: '内置命令', acceptsArgs: true, requiresAppServer: true },
    { name: 'attach', usage: '/attach', desc: '选择本地文件或图片导入到当前对话', group: '内置命令', acceptsArgs: false },
    { name: 'new', usage: '/new', desc: '新建一个空白对话', group: '内置命令', acceptsArgs: false },
    { name: 'undo', usage: '/undo [步数]', desc: '回退撤销最近 N 轮对话（默认 1 轮，不撤销本地文件修改）', group: '内置命令', acceptsArgs: true, requiresAppServer: true },
    { name: 'fork', usage: '/fork [分支标题]', desc: '从当前进度创建一条持久化分支对话', group: '内置命令', acceptsArgs: true, requiresAppServer: true },
    { name: 'compact', usage: '/compact', desc: '压缩当前对话上下文（Codex 原生）', group: '内置命令', acceptsArgs: false, requiresAppServer: true },
    { name: 'goal', usage: '/goal [目标]', desc: '设置或管理当前会话的持续目标模式', group: '内置命令', acceptsArgs: true, requiresAppServer: true },
    { name: 'review', usage: '/review [说明]', desc: '对当前仓库发起 Codex 代码审查', group: '内置命令', acceptsArgs: true, requiresAppServer: true },
    { name: 'model', usage: '/model [模型]', desc: '切换模型（无参数打开菜单）', group: '内置命令', acceptsArgs: true },
    { name: 'effort', usage: '/effort [强度]', desc: '切换推理深度（low/medium/high/xhigh/max/ultra）', group: '内置命令', acceptsArgs: true },
    { name: 'permissions', usage: '/permissions [模式]', desc: '切换权限模式（supervised/read-only/workspace-write/full-access）', group: '内置命令', acceptsArgs: true },
    { name: 'diff', usage: '/diff', desc: '打开右侧「改动 Diff」面板', group: '内置命令', acceptsArgs: false },
    { name: 'status', usage: '/status', desc: '打开右侧「状态与子代理」面板并刷新', group: '内置命令', acceptsArgs: false },
    { name: 'settings', usage: '/settings', desc: '查看 Codex CLI 动态配置与特性开关', group: '内置命令', acceptsArgs: false, requiresAppServer: true },
    { name: 'mcp', usage: '/mcp', desc: '查看 Codex 已加载的 MCP 服务状态', group: '内置命令', acceptsArgs: false, requiresAppServer: true },
    { name: 'skills', usage: '/skills', desc: '实时刷新并查看本机与插件的 Codex Skills', group: '内置命令', acceptsArgs: false, requiresAppServer: true },
    { name: 'plugins', usage: '/plugins', desc: '查看 Codex 已安装的插件状态', group: '内置命令', acceptsArgs: false, requiresAppServer: true },
    { name: 'resume', usage: '/resume', desc: '复制终端恢复命令 codex resume', group: '内置命令', acceptsArgs: false },
    { name: 'rename', usage: '/rename <新标题>', desc: '重命名当前对话', group: '内置命令', acceptsArgs: true },
    { name: 'abort', usage: '/abort', desc: '中止当前正在运行的回合', group: '内置命令', acceptsArgs: false },
    { name: 'help', usage: '/help', desc: '刷新并查看所有可用斜杠命令', group: '内置命令', acceptsArgs: false },
  ];

  return all
    .filter((cmd) => appServerSupported || !cmd.requiresAppServer)
    .map(({ requiresAppServer: _req, ...rest }) => rest);
}

/**
 * Dynamically aggregate all slash commands from Codex app-server (skills + plugin skills),
 * disk custom prompt markdown files, and capability-filtered built-ins.
 */
export async function listSlashCommands({ provider, codexHome = null, cwd = '', forceReload = false } = {}) {
  const [status, skills] = await Promise.all([
    typeof provider?.getStatus === 'function'
      ? provider.getStatus().catch(() => null)
      : Promise.resolve(null),
    typeof provider?.listSkills === 'function'
      ? provider.listSkills({ cwd, forceReload }).catch(() => [])
      : Promise.resolve([]),
  ]);

  const resolvedCodexHome = codexHome || status?.codexHome || null;
  const appServerSupported = status ? status.mode === 'app-server' : true;
  const prompts = listCustomPrompts({ codexHome: resolvedCodexHome, cwd });
  const builtin = getBuiltinCommands({ appServerSupported });

  return {
    builtin,
    skills: Array.isArray(skills) ? skills : [],
    prompts,
    sources: {
      mode: status?.mode || 'app-server',
      codexHome: resolvedCodexHome || join(homedir(), '.codex'),
      promptsDir: join(resolvedCodexHome || join(homedir(), '.codex'), 'prompts'),
      projectPromptsDir: cwd ? join(cwd, '.codex', 'prompts') : null,
      fetchedAt: Date.now(),
    },
  };
}
