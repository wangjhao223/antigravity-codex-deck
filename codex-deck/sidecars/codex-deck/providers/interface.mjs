import { randomUUID } from 'node:crypto';

export const PERMISSION_MODES = ['read-only', 'supervised', 'workspace-write', 'full-access'];

/**
 * Create a normalized provider event with unique id and timestamp.
 * @param {string} type
 * @param {Record<string, unknown>} [payload]
 */
export function createEvent(type, payload = {}) {
  return {
    id: randomUUID(),
    ts: Date.now(),
    type,
    ...(payload && typeof payload === 'object' ? payload : {}),
  };
}

/**
 * Map Codex Deck permission mode to Codex CLI sandboxMode, approvalPolicy, and sandboxPolicy.
 * @param {string} mode
 */
export function mapPermissionMode(mode = 'supervised') {
  switch (mode) {
    case 'read-only':
      return {
        sandboxMode: 'read-only',
        approvalPolicy: 'on-request',
        sandboxPolicy: {
          type: 'readOnly',
          networkAccess: false,
        },
      };
    case 'workspace-write':
      return {
        sandboxMode: 'workspace-write',
        approvalPolicy: 'never',
        sandboxPolicy: {
          type: 'workspaceWrite',
          writableRoots: [],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
      };
    case 'full-access':
      return {
        sandboxMode: 'danger-full-access',
        approvalPolicy: 'never',
        sandboxPolicy: {
          type: 'dangerFullAccess',
        },
      };
    case 'supervised':
    default:
      return {
        sandboxMode: 'workspace-write',
        approvalPolicy: 'on-request',
        sandboxPolicy: {
          type: 'workspaceWrite',
          writableRoots: [],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
      };
  }
}

/**
 * Normalize a command representation (string or string[]) to a display string.
 * @param {unknown} command
 */
export function formatCommand(command) {
  if (Array.isArray(command)) {
    return command.map((part) => String(part)).join(' ');
  }
  if (typeof command === 'string') {
    return command;
  }
  return '';
}

/**
 * Normalize Codex file change kind to 'create' | 'modify' | 'delete'.
 * @param {unknown} kind
 * @returns {'create' | 'modify' | 'delete'}
 */
export function mapFileChangeKind(kind) {
  const raw =
    typeof kind === 'string'
      ? kind
      : kind && typeof kind === 'object' && typeof kind.type === 'string'
        ? kind.type
        : 'modify';
  switch (raw.toLowerCase()) {
    case 'add':
    case 'create':
    case 'created':
      return 'create';
    case 'delete':
    case 'deleted':
    case 'remove':
      return 'delete';
    case 'update':
    case 'modify':
    case 'modified':
    case 'rename':
    default:
      return 'modify';
  }
}

/**
 * Normalize token usage object across camelCase and snake_case protocol variants.
 * @param {unknown} raw
 */
export function normalizeTokenUsage(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const inputTokens = Number(raw.inputTokens ?? raw.input_tokens ?? 0);
  const outputTokens = Number(raw.outputTokens ?? raw.output_tokens ?? 0);
  const cachedTokens = Number(
    raw.cachedTokens ?? raw.cachedInputTokens ?? raw.cached_input_tokens ?? 0,
  );
  return {
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
    cachedTokens: Number.isFinite(cachedTokens) ? cachedTokens : 0,
  };
}
