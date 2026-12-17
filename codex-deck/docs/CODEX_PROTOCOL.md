# Codex CLI Protocol Reference (Phase 0 Verified)

> Verified on `2026-12-17` against local environment:
> - Node.js: `v22.23.5`
> - Codex CLI: `/home/wjh/.npm-global/bin/codex` (`codex-cli 0.178.0`)
> - Schema source: `codex app-server generate-ts` + live `stdio://` handshake probe.

---

## 1. Binary Discovery & Process Environment

- Local `codex` is installed at `/home/wjh/.npm-global/bin/codex`. Desktop GUI processes often do not inherit shell `PATH`, so `codex-env.mjs` must check:
  1. `process.env.CODEX_BIN`
  2. `PATH` entries
  3. Common user/system locations: `~/.npm-global/bin`, `~/.local/bin`, `~/.volta/bin`, `~/.cargo/bin`, `~/.nvm/versions/node/*/bin`, `/usr/local/bin`, `/opt/homebrew/bin` (plus Windows `%APPDATA%\npm\codex.cmd` / `.exe`).
- Child process env sanitization:
  - Delete `CODEX_THREAD_ID`, `CODEX_SESSION_ID`.
  - Set `NO_COLOR=1`.
  - Always spawn with `shell: false, windowsHide: true`.

---

## 2. Primary Driver: `codex app-server --listen stdio://`

Transport: newline-delimited JSON-RPC 2.0 messages over `stdin` / `stdout`.

### 2.1 Handshake & Readiness

1. **Request `initialize`**:
   ```json
   {
     "jsonrpc": "2.0",
     "id": 1,
     "method": "initialize",
     "params": {
       "clientInfo": { "name": "codex-deck", "title": "Codex Deck", "version": "0.1.0" },
       "capabilities": { "experimentalApi": false, "requestAttestation": false }
     }
   }
   ```
   Observed result:
   ```json
   {
     "userAgent": "codex-deck/0.178.0 ...",
     "codexHome": "/home/wjh/.codex",
     "platformFamily": "unix",
     "platformOs": "linux"
   }
   ```
2. **Notification `initialized`**:
   ```json
   { "jsonrpc": "2.0", "method": "initialized" }
   ```
3. **Request `account/read`** (`{ "refreshToken": false }`):
   - Returns `{ account: Account | null, userId: string | null, requiresOpenaiAuth: boolean }`.
   - **Important**: On custom providers (`requiresOpenaiAuth: false`), `account` is `null` even when Codex is fully usable. Only flag "login required" when `requiresOpenaiAuth === true && !account`.
4. **Request `model/list`** (`{ "includeHidden": false }`):
   - Returns `{ data: Model[], nextCursor: string | null }`.
   - Each `Model` includes:
     - `id`, `model`, `displayName`, `description`, `isDefault`, `hidden`
     - `defaultReasoningEffort`
     - `supportedReasoningEfforts: Array<{ reasoningEffort: string, description: string }>`
   - Observed models return efforts up to `["low", "medium", "high", "xhigh", "max", "ultra"]`. Frontend must render options dynamically from `model/list`.

### 2.2 Thread & Turn RPC Methods

- **`thread/start`**:
  - Params: `{ model?: string | null, cwd?: string | null, approvalPolicy?: AskForApproval | null, sandbox?: SandboxMode | null, ephemeral?: boolean | null }`
  - `SandboxMode`: `"read-only" | "workspace-write" | "danger-full-access"`
  - `AskForApproval`: `"untrusted" | "on-request" | "never"`
  - Result: `{ thread: { id, ... }, model, cwd, approvalPolicy, sandbox, reasoningEffort }`
- **`thread/resume`**:
  - Params: `{ threadId: string, model?: string | null, cwd?: string | null, approvalPolicy?: AskForApproval | null, sandbox?: SandboxMode | null, excludeTurns?: boolean }`
  - Result: `{ thread: { id, ... }, ... }`
- **`turn/start`**:
  - Params:
    ```json
    {
      "threadId": "<providerThreadId>",
      "input": [{ "type": "text", "text": "<prompt>", "text_elements": [] }],
      "cwd": "<cwd>",
      "model": "<model-or-null>",
      "effort": "<effort-or-null>",
      "approvalPolicy": "on-request",
      "sandboxPolicy": { "type": "workspaceWrite", "writableRoots": [], "networkAccess": false, "excludeTmpdirEnvVar": false, "excludeSlashTmp": false }
    }
    ```
  - Note: `turn/start` uses `SandboxPolicy` (tagged object), whereas `thread/start` uses `SandboxMode` (string):
    - `read-only` -> `sandbox: "read-only"`, `approvalPolicy: "on-request"`, `sandboxPolicy: { type: "readOnly", networkAccess: false }`
    - `supervised` -> `sandbox: "workspace-write"`, `approvalPolicy: "on-request"`, `sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }`
    - `workspace-write` -> `sandbox: "workspace-write"`, `approvalPolicy: "never"`, `sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }`
    - `full-access` -> `sandbox: "danger-full-access"`, `approvalPolicy: "never"`, `sandboxPolicy: { type: "dangerFullAccess" }`
  - Result: `{ turn: { id: "<providerTurnId>", status: "inProgress", ... } }`
- **`turn/steer`**:
  - Params: `{ threadId, expectedTurnId, input: [{ type: "text", text, text_elements: [] }] }`
- **`turn/interrupt`**:
  - Params: `{ threadId, turnId }`

### 2.3 Server Notifications (Streaming)

| Method | Key Params | Normalized Event |
| :--- | :--- | :--- |
| `turn/started` | `{ threadId, turn }` | status / track active `providerTurnId` |
| `item/reasoning/summaryTextDelta` | `{ threadId, turnId, itemId, delta }` | `thinking_delta` |
| `item/reasoning/textDelta` | `{ threadId, turnId, itemId, delta }` | `thinking_delta` |
| `item/agentMessage/delta` | `{ threadId, turnId, itemId, delta }` | `text_delta` |
| `item/started` | `{ threadId, turnId, item }` | `command_start` (when `item.type === "commandExecution"`), `status` for other tools |
| `item/commandExecution/outputDelta` | `{ threadId, turnId, itemId, delta }` | `command_output` |
| `item/completed` | `{ threadId, turnId, item }` | `command_end` (for `commandExecution`), `file_change` (for each change in `fileChange.changes`), fallback `text_delta` if no delta arrived |
| `thread/tokenUsage/updated` | `{ threadId, turnId, tokenUsage: { total, last } }` | update `turn.usage` (`inputTokens`, `outputTokens`, `cachedTokens: cachedInputTokens`) |
| `error` | `{ threadId, turnId, willRetry, error: { message } }` | `status` (if `willRetry`) or turn error |
| `turn/completed` | `{ threadId, turn: { id, status, error } }` | finalize turn (`completed` / `aborted` / `failed`) |

`FileUpdateChange.kind` mapping:
- `{ type: "add" }` -> `'create'`
- `{ type: "delete" }` -> `'delete'`
- `{ type: "update", move_path }` -> `'modify'`

### 2.4 Server Requests (Interactive Approvals)

Server sends a JSON-RPC request with `id`, `method`, `params`. Client responds with `{ jsonrpc: "2.0", id, result }`.

| Method | Normalized `kind` | Response on `allow` | Response on `deny` |
| :--- | :--- | :--- | :--- |
| `item/commandExecution/requestApproval` | `'network'` if `networkApprovalContext` else `'command'` | `{ decision: "accept" }` | `{ decision: "decline" }` |
| `item/fileChange/requestApproval` | `'file_write'` | `{ decision: "accept" }` | `{ decision: "decline" }` |
| `item/permissions/requestApproval` | `'file_write'` or `'network'` | `{ permissions: params.permissions, scope: "turn" }` | `{ permissions: {}, scope: "turn" }` |
| `execCommandApproval` / `applyPatchApproval` (legacy) | `'command'` / `'file_write'` | `{ decision: "approved" }` | `{ decision: "denied" }` |

---

## 3. Fallback Driver: `codex exec --json` / `codex exec resume`

Used automatically if `app-server` handshake fails or is unavailable.

- **New thread**:
  - `codex exec --json --color never --skip-git-repo-check -C <cwd> -s <sandboxMode> [-m <model>] [-c model_reasoning_effort=<effort>] -`
  - Pipe prompt via `stdin` and close `stdin`.
  - For `full-access`, pass `--dangerously-bypass-approvals-and-sandbox` (or `-s danger-full-access`).
- **Resume thread** (note: `codex exec resume` does NOT accept `-C` or `-s`; pass `cwd` via `spawn` options):
  - `codex exec resume --json --skip-git-repo-check [-m <model>] [-c model_reasoning_effort=<effort>] <providerThreadId> -`
- Parse stdout NDJSON lines defensively to extract thread/session ID, reasoning/agent message deltas, command executions, file changes, usage, and completion/error events.
