import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { buildCodexEnv } from './codex-env.mjs';

const execFileAsync = promisify(execFile);

const PERSISTENT_MODEL_MESSAGE_KEYS = [
  'persistent_turn_budget',
  'persistent_instructions',
];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneValue(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  try {
    return structuredClone(value);
  } catch {
    return Array.isArray(value) ? [...value] : { ...value };
  }
}

function parseTomlBasicString(raw) {
  let out = '';
  let i = 1; // skip opening '"'
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"') {
      const rest = raw.slice(i + 1).trim();
      if (rest && !rest.startsWith('#')) {
        return null;
      }
      return out;
    }
    if (ch === '\\') {
      i += 1;
      if (i >= raw.length) return null;
      const esc = raw[i];
      switch (esc) {
        case 'b': out += '\b'; break;
        case 't': out += '\t'; break;
        case 'n': out += '\n'; break;
        case 'f': out += '\f'; break;
        case 'r': out += '\r'; break;
        case '"': out += '"'; break;
        case '\\': out += '\\'; break;
        case 'u': {
          const hex = raw.slice(i + 1, i + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
          out += String.fromCodePoint(Number.parseInt(hex, 16));
          i += 4;
          break;
        }
        case 'U': {
          const hex = raw.slice(i + 1, i + 9);
          if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
          const cp = Number.parseInt(hex, 16);
          if (cp > 0x10ffff) return null;
          out += String.fromCodePoint(cp);
          i += 8;
          break;
        }
        default:
          return null;
      }
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return null;
}

function parseTomlLiteralString(raw) {
  const closeIdx = raw.indexOf("'", 1);
  if (closeIdx === -1) return null;
  const rest = raw.slice(closeIdx + 1).trim();
  if (rest && !rest.startsWith('#')) {
    return null;
  }
  return raw.slice(1, closeIdx);
}

/**
 * Parse a top-level `model_catalog_json = "..."` (or `'...'`) entry from TOML text.
 * Ignores comments and any keys nested inside `[table]` sections.
 * Expands leading `~/` against the user's home directory and relative paths against `codexHome`.
 *
 * @param {string} tomlText
 * @param {string} codexHome
 * @returns {string | null}
 */
export function parseModelCatalogPathFromToml(tomlText, codexHome) {
  if (typeof tomlText !== 'string' || !tomlText) {
    return null;
  }

  const lines = tomlText.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    if (trimmed.startsWith('[')) {
      break;
    }
    const match = /^model_catalog_json\s*=\s*(.+)$/.exec(trimmed);
    if (!match) {
      continue;
    }
    const rhs = match[1].trim();
    let parsed = null;
    if (rhs.startsWith('"') && !rhs.startsWith('"""')) {
      parsed = parseTomlBasicString(rhs);
    } else if (rhs.startsWith("'") && !rhs.startsWith("'''")) {
      parsed = parseTomlLiteralString(rhs);
    }
    if (!parsed || !parsed.trim()) {
      return null;
    }
    const candidate = parsed.trim();
    if (candidate === '~') {
      return homedir();
    }
    if (candidate.startsWith('~/') || candidate.startsWith('~\\')) {
      return resolve(homedir(), candidate.slice(2));
    }
    if (isAbsolute(candidate)) {
      return resolve(candidate);
    }
    return codexHome ? resolve(codexHome, candidate) : resolve(candidate);
  }

  return null;
}

/**
 * Strip provider prefix from a model slug (e.g. `dbcc/gpt-6.3-astra` -> `gpt-6.3-astra`).
 *
 * @param {string} slug
 * @returns {string}
 */
export function resolveBaseModelSlug(slug) {
  if (typeof slug !== 'string') {
    return '';
  }
  const slashIdx = slug.lastIndexOf('/');
  if (slashIdx >= 0 && slashIdx < slug.length - 1) {
    return slug.slice(slashIdx + 1);
  }
  return slug;
}

function getEffortKey(entry) {
  if (typeof entry === 'string') {
    return entry || null;
  }
  if (isPlainObject(entry) && typeof entry.effort === 'string' && entry.effort) {
    return entry.effort;
  }
  return null;
}

function extractModelsArray(catalog) {
  if (Array.isArray(catalog)) {
    return catalog;
  }
  if (isPlainObject(catalog) && Array.isArray(catalog.models)) {
    return catalog.models;
  }
  return null;
}

/**
 * Merge a user's custom model catalog with Codex CLI's built-in catalog.
 * Preserves 100% of user fields while inheriting built-in reasoning effort levels,
 * persistent-mode `model_messages` metadata, service tiers, and speed tiers.
 *
 * @param {object | Array<object>} userCatalog
 * @param {object | Array<object>} builtinCatalog
 * @returns {{ catalog: object | Array<object>, mergedCount: number, addedEfforts: Array<{ slug: string, effort: string }> }}
 */
export function mergeModelCatalogWithBuiltin(userCatalog, builtinCatalog) {
  const userModels = extractModelsArray(userCatalog);
  const builtinModels = extractModelsArray(builtinCatalog);

  if (!userModels || !builtinModels) {
    return {
      catalog: userCatalog,
      mergedCount: 0,
      addedEfforts: [],
    };
  }

  const exactBuiltin = new Map();
  const baseBuiltin = new Map();

  for (const model of builtinModels) {
    if (!isPlainObject(model) || typeof model.slug !== 'string' || !model.slug) {
      continue;
    }
    if (!exactBuiltin.has(model.slug)) {
      exactBuiltin.set(model.slug, model);
    }
    const baseSlug = resolveBaseModelSlug(model.slug);
    if (baseSlug && !baseBuiltin.has(baseSlug)) {
      baseBuiltin.set(baseSlug, model);
    }
  }

  let mergedCount = 0;
  const addedEfforts = [];

  const mergedModels = userModels.map((userModel) => {
    if (!isPlainObject(userModel)) {
      return userModel;
    }
    const slug = typeof userModel.slug === 'string' ? userModel.slug : '';
    const builtin = exactBuiltin.get(slug) ?? baseBuiltin.get(resolveBaseModelSlug(slug));
    if (!builtin) {
      return { ...userModel };
    }

    mergedCount += 1;
    const merged = { ...userModel };

    // 1. supported_reasoning_levels: built-in order + extra custom user efforts (deduped by effort).
    if (Array.isArray(builtin.supported_reasoning_levels) && builtin.supported_reasoning_levels.length > 0) {
      const userLevels = Array.isArray(userModel.supported_reasoning_levels)
        ? userModel.supported_reasoning_levels
        : [];
      const userEffortKeys = new Set();
      for (const entry of userLevels) {
        const key = getEffortKey(entry);
        if (key) {
          userEffortKeys.add(key);
        }
      }

      const nextLevels = [];
      const seenEfforts = new Set();

      for (const entry of builtin.supported_reasoning_levels) {
        const key = getEffortKey(entry);
        if (!key || seenEfforts.has(key)) continue;
        seenEfforts.add(key);
        nextLevels.push(isPlainObject(entry) ? cloneValue(entry) : entry);
        if (!userEffortKeys.has(key)) {
          addedEfforts.push({ slug, effort: key });
        }
      }

      for (const entry of userLevels) {
        const key = getEffortKey(entry);
        if (!key || seenEfforts.has(key)) continue;
        seenEfforts.add(key);
        nextLevels.push(isPlainObject(entry) ? cloneValue(entry) : entry);
      }

      merged.supported_reasoning_levels = nextLevels;
    }

    // 2. model_messages persistent-mode metadata: copy ONLY missing persistent keys.
    if (isPlainObject(builtin.model_messages)) {
      const userMessages = isPlainObject(userModel.model_messages) ? userModel.model_messages : null;
      const keysToCopy = PERSISTENT_MODEL_MESSAGE_KEYS.filter(
        (key) =>
          Object.prototype.hasOwnProperty.call(builtin.model_messages, key)
          && builtin.model_messages[key] !== undefined
          && (!userMessages
            || !Object.prototype.hasOwnProperty.call(userMessages, key)
            || userMessages[key] === undefined),
      );
      if (keysToCopy.length > 0) {
        const nextMessages = userMessages ? { ...userMessages } : {};
        for (const key of keysToCopy) {
          nextMessages[key] = cloneValue(builtin.model_messages[key]);
        }
        merged.model_messages = nextMessages;
      }
    }

    // 3. service_tiers: merge built-in with user overrides (deduped by id).
    const builtinTiers = Array.isArray(builtin.service_tiers) ? builtin.service_tiers : [];
    const userTiers = Array.isArray(userModel.service_tiers) ? userModel.service_tiers : [];
    if (builtinTiers.length > 0 || userTiers.length > 0) {
      const userTierById = new Map();
      for (const tier of userTiers) {
        if (isPlainObject(tier) && typeof tier.id === 'string' && tier.id) {
          userTierById.set(tier.id, tier);
        }
      }

      const nextTiers = [];
      const seenIds = new Set();

      for (const tier of builtinTiers) {
        if (!isPlainObject(tier) || typeof tier.id !== 'string' || !tier.id || seenIds.has(tier.id)) {
          continue;
        }
        seenIds.add(tier.id);
        nextTiers.push(cloneValue(userTierById.get(tier.id) ?? tier));
      }

      for (const tier of userTiers) {
        if (!isPlainObject(tier) || typeof tier.id !== 'string' || !tier.id || seenIds.has(tier.id)) {
          continue;
        }
        seenIds.add(tier.id);
        nextTiers.push(cloneValue(tier));
      }

      merged.service_tiers = nextTiers;
    }

    // 4. additional_speed_tiers: merge unique entries preserving order.
    const builtinSpeed = Array.isArray(builtin.additional_speed_tiers) ? builtin.additional_speed_tiers : [];
    const userSpeed = Array.isArray(userModel.additional_speed_tiers) ? userModel.additional_speed_tiers : [];
    if (builtinSpeed.length > 0 || userSpeed.length > 0) {
      const nextSpeed = [];
      const seenSpeed = new Set();
      for (const entry of [...builtinSpeed, ...userSpeed]) {
        if (typeof entry !== 'string' || !entry || seenSpeed.has(entry)) {
          continue;
        }
        seenSpeed.add(entry);
        nextSpeed.push(entry);
      }
      merged.additional_speed_tiers = nextSpeed;
    }

    return merged;
  });

  return {
    catalog: Array.isArray(userCatalog)
      ? mergedModels
      : { ...userCatalog, models: mergedModels },
    mergedCount,
    addedEfforts,
  };
}

function resolveCodexHome(env) {
  if (env?.CODEX_HOME) {
    return env.CODEX_HOME;
  }
  if (env?.HOME) {
    return join(env.HOME, '.codex');
  }
  return join(homedir(), '.codex');
}

/**
 * Generate a read-only-derived runtime model catalog overlay combining the user's
 * custom `model_catalog_json` with Codex CLI's built-in `debug models` catalog.
 * Never modifies the user's `~/.codex/config.toml` or `models.json`.
 * Returns `null` cleanly if no custom catalog is configured or if probing fails.
 *
 * @param {object} options
 * @param {string | null | undefined} options.binPath
 * @param {Record<string, string | undefined>} [options.env]
 * @param {string | null | undefined} options.dataDir
 * @param {number} [options.execTimeoutMs]
 * @returns {Promise<{ overlayPath: string, sourcePath: string, mergedCount: number, addedEfforts: Array<{ slug: string, effort: string }> } | null>}
 */
export async function prepareRuntimeModelCatalogOverlay({
  binPath,
  env = process.env,
  dataDir,
  execTimeoutMs = 5000,
} = {}) {
  try {
    if (!binPath || !dataDir) {
      return null;
    }

    const codexHome = resolveCodexHome(env);
    const configPath = join(codexHome, 'config.toml');
    const tomlText = readFileSync(configPath, 'utf8');
    const sourcePath = parseModelCatalogPathFromToml(tomlText, codexHome);
    if (!sourcePath) {
      return null;
    }

    const userCatalogRaw = readFileSync(sourcePath, 'utf8');
    const userCatalog = JSON.parse(userCatalogRaw);
    if (!extractModelsArray(userCatalog)) {
      return null;
    }

    const emptyProbeDir = join(dataDir, '.codex-builtin-probe');
    mkdirSync(emptyProbeDir, { recursive: true });

    const { stdout } = await execFileAsync(binPath, ['debug', 'models'], {
      env: {
        ...buildCodexEnv(env),
        CODEX_HOME: emptyProbeDir,
      },
      timeout: execTimeoutMs,
      maxBuffer: 25 * 1024 * 1024,
      windowsHide: true,
    });

    const builtinCatalog = JSON.parse(stdout);
    if (!extractModelsArray(builtinCatalog)) {
      return null;
    }

    const { catalog: mergedCatalog, mergedCount, addedEfforts } = mergeModelCatalogWithBuiltin(
      userCatalog,
      builtinCatalog,
    );
    if (mergedCount === 0) {
      return null;
    }

    mkdirSync(dataDir, { recursive: true });
    const overlayPath = join(dataDir, 'runtime-models.json');
    const tmpPath = `${overlayPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(mergedCatalog, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    renameSync(tmpPath, overlayPath);

    return {
      overlayPath,
      sourcePath,
      mergedCount,
      addedEfforts,
    };
  } catch {
    return null;
  }
}
