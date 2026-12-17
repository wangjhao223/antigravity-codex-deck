# Codex Deck — 类 T3 Code 思路的轻量 Antigravity Sidecar 插件实施方案

> **目标**：在 Antigravity 桌面端内提供一个**零主模型消耗、打开即可直接新建纯 Codex CLI 对话**的原生 Sidecar 插件。架构上借鉴 [T3 Code](https://github.com/pingdotgg/t3code) 的 `Provider → Project → Thread → Turn → Event` 归一化模型与 Per-Thread Git Worktree 隔离思路，但保持轻量单包、零侵入、易维护。

---

## 1. 目标定位与边界原则

### 核心目标
1. **直接开聊，零主模型消耗**：无需先打开 Antigravity 主对话让 Gemini 启动子代理，所有消息直接走 `Sidecar UI → 本地 Sidecar 服务 → 本机 codex CLI`。
2. **原生合规，抗升级**：严格使用 Antigravity 官方 `sidecar.json`（Web UI）规范；**不修改 `app.asar`、不依赖 CDP 注入、不侵入 `agy-powertools` 目录**。
3. **类 T3 Code 核心体验**：
   - 复用本机已登录订阅（BYOS，直接继承 `~/.codex` 配置与登录态）；
   - 归一化 Provider 事件模型（V1 专注 Codex，架构平滑扩展 Claude Code CLI / 其他 ACP Agent）；
   - 基于 `codex app-server` 的流式交互、运行中审批与中途纠偏（附 `codex exec` 自动降级）；
   - 可选的 Per-Thread **Git Worktree 隔离**，让 Codex 与 Antigravity 主对话并行改同一仓库互不踩踏。

### 明确不做的范围（防过度设计）
- 不接回 `agy acp`（已在 Antigravity 客户端内，避免套娃）；
- 不做远程穿透、移动端 App 或完整 GitHub PR 管理流；
- 不重复实现用量统计、汉化或主界面修改（继续留给 `agy-powertools`）。

---

## 2. 总体架构与目录设计

### 2.1 系统架构图

```mermaid
flowchart LR
    subgraph AGY["Antigravity 桌面端"]
        UI["Sidecar WebView (右侧辅助栏 / 最大化)"]
    end

    subgraph SC["本地 Sidecar 进程 (Node.js, 127.0.0.1)"]
        HTTP["HTTP REST + SSE 推流服务"]
        ORCH["Thread & Turn 编排器"]
        WT["Git Worktree 管理器"]
        STORE["JSON / SQLite 状态持久化"]
        subgraph PROV["Provider 适配层"]
            CAS["CodexAppServerAdapter (主)"]
            CEX["CodexExecAdapter (降级)"]
            EXT["未来扩展: Claude / ACP"]
        end
    end

    CLI["本机 codex CLI (~/.codex 登录态)"]
    REPO["本地 Git 仓库 & 隔离 Worktrees"]

    UI <-->|"HTTP REST + SSE (x-sidecar-token)"| HTTP
    HTTP <--> ORCH
    ORCH <--> STORE
    ORCH <--> WT
    ORCH <--> PROV
    CAS <-->|"JSON-RPC 2.0 (stdio)"| CLI
    CEX <-->|"NDJSON (stdio)"| CLI
    WT <--> REPO
    CLI <--> REPO
```

### 2.2 插件目录结构（安装即用）

推荐插件目录：`~/.gemini/config/plugins/codex-deck/`  
持久化数据目录：`~/.gemini/antigravity/plugin_data/codex-deck/`

```text
~/.gemini/config/plugins/codex-deck/
├── plugin.json                        # Antigravity 插件清单（仅用官方白名单字段）
├── README.md                          # 使用说明与卸载步骤
├── assets/
│   └── logo.svg                       # 插件图标
└── sidecars/
    └── codex-deck/
        ├── sidecar.json               # Sidecar 进程与 AUX_PANE 视图配置
        ├── main.mjs                   # 入口：读取环境变量、启动 HTTP/SSE、处理信号退出
        ├── server/
        │   ├── http.mjs               # 路由、Token 鉴权、静态资源与 /preload.js 透传
        │   ├── sse.mjs                # 事件总线与 SSE 客户端广播
        │   ├── store.mjs              # Project / Thread / Turn 原子落盘存储
        │   ├── worktree.mjs           # Git Worktree 创建、Diff 统计、合并与清理
        │   └── orchestrator.mjs       # 线程生命周期、审批挂起队列、中断控制
        ├── providers/
        │   ├── interface.mjs          # Provider 统一接口与归一化事件工厂
        │   ├── codex-env.mjs          # codex 二进制探测与安全子进程环境变量构建
        │   ├── codex-app-server.mjs   # 主驱动：codex app-server --listen stdio://
        │   └── codex-exec.mjs         # 降级驱动：codex exec --json / resume
        └── public/                    # 构建好的静态前端产物（运行时零 node_modules）
            ├── index.html
            ├── app.js
            └── app.css
```

> **开发态建议**：源码仓库放在独立项目目录（例如 `/home/wjh/.gemini/antigravity/scratch/codex-deck`），通过 `scripts/install.mjs` 将运行产物同步/复制到 `~/.gemini/config/plugins/codex-deck/`，方便迭代与版本管理。

---

## 3. Antigravity 官方 Sidecar 接入规范（关键避坑）

### 3.1 `plugin.json`
严格使用 Antigravity 支持的顶层字段（未知字段会被静默丢弃）：

```json
{
  "name": "codex-deck",
  "displayName": "Codex Deck",
  "version": "0.1.0",
  "description": "Standalone local Codex CLI workspace inside Antigravity with zero main-model usage, persistent threads, approvals, and Git worktree isolation.",
  "logo": "assets/logo.svg"
}
```

### 3.2 `sidecars/codex-deck/sidecar.json`

```json
{
  "command": "node",
  "args": ["main.mjs"],
  "env": {
    "NODE_USE_ENV_PROXY": "0"
  },
  "restart_policy": "always",
  "display_name": "Codex Deck",
  "description": "Direct local Codex CLI chat threads with worktree isolation.",
  "has_web_ui": true,
  "agent_permissions": {
    "allows_user_interactions": false
  },
  "ui_config": {
    "display_name": "Codex Deck",
    "views": [
      {
        "path": "/",
        "entrypoint": "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
        "title": "Codex Deck"
      }
    ]
  }
}
```

### 3.3 宿主环境变量、鉴权与主题继承（实测已验证）
Antigravity 启动 Sidecar 时会注入以下环境变量，后端必须严格遵循：
1. **监听地址**：读取 `process.env.ANTIGRAVITY_SIDECAR_WEB_PORT`（支持开发态通过 `CODEX_DECK_PORT` 兜底独立调试），**仅绑定 `127.0.0.1`**，绝不监听 `0.0.0.0`。
2. **Token 鉴权**：
   - 宿主读取 `process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN`，加载 WebView 时会在 URL 上附带 `?token=...`。
   - 前端通过 `new URLSearchParams(location.search).get('token')` 提取，并在所有 `fetch` 中携带请求头 `x-sidecar-token`，在 `EventSource` 中携带 `?token=...`。
   - 服务端除 `GET /`（页面壳）、静态资源与 `GET /preload.js` 外，所有 `/api/*` 均使用 `crypto.timingSafeEqual` 校验 Token。
3. **宿主主题无缝适配**：
   - 在 `index.html` 的 `<head>` 中加载 `<script src="/preload.js"></script>`。
   - 服务端从 `${ANTIGRAVITY_APP_DATA_DIR}/lib/node_modules/sidecar_sdk/preload.js`（回退 `~/.gemini/antigravity/lib/node_modules/sidecar_sdk/preload.js`）读取并响应 `/preload.js`（文件不存在时返回空脚本以兼容浏览器独立预览）。
   - CSS 优先复用 `--background`、`--foreground`、`--card`、`--border`、`--secondary`、`--muted-foreground`、`--primary`、`--error` 等语义变量，并提供深浅色回退值。
4. **优雅退出**：监听 `SIGINT` / `SIGTERM`，向所有运行中的 `codex` 子进程发送终止信号并在超时后强杀，落盘未完成的 Turn 状态，防止孤儿进程残留。

---

## 4. 归一化领域模型（借鉴 T3 Code）

所有后端事件都先转换为以下稳定结构再落盘与广播，确保未来接入其他 CLI 时前端零改动：

```ts
interface Project {
  id: string;
  name: string;
  rootPath: string;          // 本地绝对路径
  isGitRepo: boolean;
  defaultBranch?: string;
  createdAt: number;
  lastUsedAt: number;
}

interface Thread {
  id: string;                // 插件内部 Thread ID (UUID)
  projectId: string;
  title: string;             // 首条消息自动截取，支持 F2/双击重命名
  providerId: 'codex' | string;
  providerThreadId?: string; // Codex 返回的原生 thread/session ID（用于 resume）
  model: string;             // 例如 'default' 或精确 model slug
  reasoningEffort: string;   // '' | 'low' | 'medium' | 'high' | 'xhigh' ...
  permissionMode: 'read-only' | 'workspace-write' | 'full-access' | 'supervised';
  workspaceMode: 'direct' | 'worktree';
  cwd: string;               // 实际执行目录（direct=project.rootPath, worktree=隔离目录）
  worktreeBranch?: string;   // 例如 'codex-deck/<short-id>'
  status: 'idle' | 'running' | 'waiting_approval' | 'error';
  archived: boolean;
  createdAt: number;
  updatedAt: number;
}

interface Turn {
  id: string;
  threadId: string;
  prompt: string;
  status: 'running' | 'waiting_approval' | 'completed' | 'aborted' | 'failed';
  startedAt: number;
  finishedAt?: number;
  usage?: { inputTokens: number; outputTokens: number; cachedTokens?: number };
  events: NormalizedEvent[];
  error?: string;
}

type NormalizedEvent =
  | { id: string; ts: number; type: 'thinking_delta'; text: string }
  | { id: string; ts: number; type: 'text_delta'; text: string }
  | { id: string; ts: number; type: 'command_start'; callId: string; command: string; cwd?: string }
  | { id: string; ts: number; type: 'command_output'; callId: string; chunk: string }
  | { id: string; ts: number; type: 'command_end'; callId: string; exitCode: number }
  | { id: string; ts: number; type: 'file_change'; path: string; kind: 'create' | 'modify' | 'delete'; diff?: string }
  | { id: string; ts: number; type: 'approval_request'; approvalId: string; kind: 'command' | 'file_write' | 'network'; summary: string; detail: unknown }
  | { id: string; ts: number; type: 'approval_resolved'; approvalId: string; decision: 'allow' | 'deny' }
  | { id: string; ts: number; type: 'status'; message: string };
```

> **持久化策略**：
> - 元数据（Project 列表、Thread 索引）：`~/.gemini/antigravity/plugin_data/codex-deck/index.json`（原子写入：`tmp + rename`）。
> - 每个 Thread 的完整 Turn 记录独立存放：`~/.gemini/antigravity/plugin_data/codex-deck/threads/<threadId>.json`，避免单文件膨胀导致读写卡顿。

---

## 5. Codex Provider 双层驱动设计

### 5.1 环境探测与安全隔离（`codex-env.mjs`）
- **路径查找**：优先 `process.env.CODEX_BIN`，其次 `PATH` 中的 `codex`（Linux/macOS 额外兜底常见 npm/nvm/volta/cargo/homebrew 路径；Windows 兼容 `.cmd`/`.exe`）。
- **子进程环境清理**：
  - 删除 `CODEX_THREAD_ID`、`CODEX_SESSION_ID`（避免继承外层会话污染新线程）；
  - 设置 `NO_COLOR=1`；
  - 全部使用 `spawn(bin, args, { shell: false, windowsHide: true })`，彻底杜绝命令注入。

### 5.2 主驱动：`codex app-server --listen stdio://`（JSON-RPC 2.0）
- **Phase 0 必做探测**：在写适配器之前，先在本机执行 `codex --version` 和一次短生命周期的 `codex app-server --listen stdio://` 握手测试（发送 `initialize` + 查询模型列表），**以本机实测的 JSON-RPC 方法名、参数和通知结构为准，禁止猜测协议字段**。
- **核心能力映射**：
  1. `listModels()`：动态获取本机 Codex 支持的模型 slug 及每个模型支持的 `reasoningEfforts`；
  2. `startTurn(thread, prompt)`：若无 `providerThreadId` 则新建原生线程并记录 ID，否则在既有线程上开启新 Turn；
  3. `steerTurn(thread, text)`：Turn 运行中插入纠偏指令；
  4. `respondApproval(approvalId, decision)`：将用户在前端点击的 Allow / Deny 回写给 `app-server` 挂起的审批请求；
  5. `abortTurn(thread)`：发送中断 RPC（超时则回退信号终止）；
  6. **进程自愈**：如果常驻 `app-server` 意外崩溃，标记受影响 Turn 为 `failed`，记录明确错误，下次发送时自动重建进程并按 `providerThreadId` 恢复。

### 5.3 降级驱动：`codex exec --json` + `codex exec resume`
- 当本机 Codex 版本不支持 `app-server` 或握手失败时自动降级（前端顶部以徽标提示当前处于「兼容模式（不支持运行中审批与纠偏）」）。
- 首次运行：`codex exec --json --sandbox <mode> -C <cwd> ...`；
- 续聊运行：`codex exec resume <providerThreadId> --json ...`；
- 逐行解析 stdout NDJSON 映射为 `NormalizedEvent`。

---

## 6. Per-Thread Git Worktree 隔离设计（`server/worktree.mjs`）

这是在 Antigravity 内并行使用主对话（Gemini）与 Codex 时的核心安全网：

1. **前置检查**：仅当项目为有效 Git 仓库且至少有一个 commit 时允许勾选「独立 Worktree」。
2. **路径规范**：Worktree 统一存放在插件数据目录 `~/.gemini/antigravity/plugin_data/codex-deck/worktrees/<projectHash>/<threadShortId>`，分支名 `codex-deck/<threadShortId>`，**绝不在用户代码仓库内新建隐藏子目录**。
3. **实时 Diff 查看**：在面板顶部提供「改动文件（+A / -D）」按钮，后端在 `thread.cwd` 下执行 `git status --porcelain` 与 `git diff`（对超大文件做字节截断保护），点击文件即可展开 Unified Diff。
4. **安全回并流程（绝不自动强推/覆盖）**：
   - 提供「生成 Patch / 合并到主分支」动作；
   - 执行前先检测主仓库工作区是否干净（若主仓库有未提交修改，拒绝直接 merge 并提示先提交/stash，或只导出 `.patch`）；
   - 合并成功后提供一键「清理 Worktree 与临时分支」按钮（执行 `git worktree remove` + `git branch -d`）。

---

## 7. 本地 HTTP REST + SSE 接口设计

> **为什么选 HTTP REST + SSE 而非先上 WebSocket？**  
> Node.js 内置 `node:http` **零外部依赖**即可实现稳定的 SSE 推流 + REST 写操作，无需引入 `ws` 等依赖，安装即跑、跨平台零编译问题。

| 方法与路径 | 用途 | 说明 |
| :--- | :--- | :--- |
| `GET /api/bootstrap` | 初始化快照 | 返回 Codex 检测状态、模型目录、Projects、Threads 摘要 |
| `GET /api/events` | 全局 SSE 流 | 实时推送所有 Thread 的 `NormalizedEvent`、状态变更与审批通知 |
| `POST /api/projects` | 添加项目 | 校验绝对路径存在性与 Git 状态 |
| `DELETE /api/projects/:id` | 移除项目 | 仅移除索引，不删本地代码 |
| `POST /api/threads` | **直接新建对话** | 参数：`projectId`, `model`, `reasoningEffort`, `permissionMode`, `workspaceMode`, `initialPrompt?` |
| `GET /api/threads/:id` | 获取完整对话 | 返回 Thread 元信息 + 全部 Turns 与 Events |
| `PATCH /api/threads/:id` | 更新对话配置 | 重命名、归档、切换下轮模型/Effort/权限 |
| `DELETE /api/threads/:id` | 删除对话 | 若关联 Worktree，支持 `removeWorktree: true` |
| `POST /api/threads/:id/turns` | 发送消息 | 立即返回 `{ turnId }`，流式内容通过 SSE 推送 |
| `POST /api/threads/:id/steer` | 运行中插话纠偏 | 仅 `app-server` 驱动可用 |
| `POST /api/threads/:id/abort` | 中止当前回合 | 触发中断并释放锁 |
| `POST /api/approvals/:id` | 响应审批 | `{ decision: 'allow' \| 'deny' }` |
| `GET /api/threads/:id/diff` | 查看改动 Diff | 实时读取 `git status` + `git diff` |
| `POST /api/threads/:id/worktree/merge` | 回并 Worktree | 带脏工作区检查与冲突报错 |

---

## 8. 前端 UI 与交互设计

### 8.1 技术栈选择（二选一，推荐方案 A）
- **方案 A（推荐）**：开发期使用 Vite + Preact（或 React）+ 轻量原生 CSS 变量，构建为 2~3 个静态文件输出到 `sidecars/codex-deck/public/`。运行时后端零构建工具、零 `node_modules`。
- **方案 B（极简零构建）**：纯原生 ESM + 少量内置 Markdown/Diff 渲染函数，改动即刷新，零打包步骤。

### 8.2 响应式双形态布局（核心体验）
因为 Antigravity 右侧辅助栏平时较窄（~360–480px），最大化后又很宽（>900px），前端必须做**容器宽度响应式**：
- **窄栏模式（`< 720px`）**：
  - 顶部紧凑工具条：汉堡菜单（抽屉式项目/Thread 切换）+ `+ 新建` 按钮 + 当前模型/权限胶囊 + Diff 计数徽章；
  - 中间：对话流（思考块默认折叠、命令块显示首行命令与状态灯、审批请求以醒目交互卡片固定显示）；
  - 底部：多行自适应输入框（`Enter` 发送、`Shift+Enter` 换行、运行中显示「插话」或「中止」按钮）。
- **宽屏 / 最大化模式（`>= 720px`）**：
  - 左侧固定 `240px` 侧栏：按 Project 分组的 Thread 树（带运行中呼吸灯、等待审批琥珀徽标、`+ 新建`）；
  - 中间：主对话流与输入框；
  - 右侧可选滑出抽屉：当前 Thread 的文件改动与 Unified Diff 预览。

### 8.3 细节体验
- 一键复制终端恢复命令：`codex resume <providerThreadId>`；
- 当本机未安装或未登录 `codex` 时，展示清晰的一键诊断卡（显示检测路径、报错原文和登录指引 `codex login`）；
- 严禁使用 `innerHTML` 拼接未转义的任意输出（Markdown 渲染必须做严格 HTML 转义 / XSS 过滤）。

---

## 9. 分阶段实施路线（供新对话按步执行）

### Phase 0：本机环境与 Codex 协议实测（约 15 分钟）
1. 确认本机 Node.js 版本（要求 `>= 22`）及 `codex` 可执行文件路径与版本；
2. 编写一个临时探测脚本，实测 `codex app-server --listen stdio://` 的 `initialize`、模型列表、新建线程、发起 Turn、接收流式事件和审批请求的确切 JSON-RPC schema；
3. 将实测协议摘要记录到仓库 `docs/CODEX_PROTOCOL.md`，作为后续编码唯一真源。

### Phase 1（MVP）：Sidecar 骨架 + 纯 Codex 对话闭环
1. 初始化项目结构、`plugin.json`、`sidecars/codex-deck/sidecar.json`；
2. 实现 `main.mjs`、`http.mjs`（端口/Token 鉴权、`/preload.js`）、`sse.mjs`、`store.mjs`；
3. 实现 `codex-env.mjs` + `codex-app-server.mjs`（以及 `codex-exec.mjs` 降级）；
4. 实现 MVP 前端：添加项目目录、直接新建 Thread、选择模型/Effort/权限、多轮流式对话、思考/命令折叠、中止、历史持久化与切换；
5. 安装到 `~/.gemini/config/plugins/codex-deck/`，在 Antigravity Plugins 页启用并端到端实测。

### Phase 2（T3 Code 核心体验）：审批、纠偏与 Worktree 隔离
1. 补全 `approval_request` 前端交互卡片（Allow / Deny + 超时与重连恢复）；
2. 补全运行中插话纠偏（`POST /api/threads/:id/steer`）；
3. 实现 `server/worktree.mjs`：新建对话勾选隔离 Worktree、实时 Diff 抽屉、安全合并回主分支与一键清理；
4. 增加单元测试覆盖：`store.mjs` 原子写入、`http.mjs` Token 鉴权、`worktree.mjs` 隔离与合并边界、`codex` 事件归一化解析器。

### Phase 3（打磨与可选增强）
1. **可选左侧栏全屏入口（MCP App 壳）**：按需补充极简 `mcp_config.json`，声明 `entrypoints: [{ type: "global", title: "Codex Deck" }]` 与 `visibility: ["app"]`；
2. **多 Provider 扩展**：新增 `providers/claude-cli.mjs` 或通用 ACP Adapter，验证前端零改动接入第二套本地 CLI；
3. **跨对话轻联动（可选）**：提供「复制当前 Thread 摘要」按钮，方便人工贴回 Antigravity 主对话，不强制耦合。

---

## 10. 验收标准清单

- [ ] **零主模型消耗**：在 Antigravity 中无需新建或发送任何主对话消息，打开 Codex Deck 即可直接新建并完成多轮 Codex 对话。
- [ ] **断线与切换不丢任务**：Codex 运行中途关闭侧栏标签页或刷新面板，任务在后台继续完成，重新打开后完整恢复消息与实时流。
- [ ] **安全鉴权**：未带合法 `x-sidecar-token` / `?token=` 的 `/api/*` 请求一律返回 `401`。
- [ ] **无孤儿进程**：关闭 Antigravity 或禁用插件触发 `SIGTERM` 后，所有 `codex` 子进程 cleanly 退出。
- [ ] **Worktree 隔离验证**：在 Worktree 模式下让 Codex 修改文件，主仓库工作区保持完全干净；查看 Diff 正常，合并后改动准确落入主分支且 Worktree 可干净移除。
- [ ] **升级兼容**：不修改 `agy-powertools` 或 Antigravity 安装目录任何文件，卸载仅需删除插件目录与数据目录。

---

## 11. 可直接复制给新对话的启动指令

你可以直接把下面这段话发给新对话开始执行：

> 请阅读方案文档 `/home/wjh/.gemini/antigravity/brain/bdf1f0a2-8896-4907-aa1c-f1c0b6f66d71/codex-deck-implementation-plan.md`，我们在 `/home/wjh/.gemini/antigravity/scratch/codex-deck` 创建项目并按方案分阶段落地。  
> 第一步先执行 **Phase 0（本机环境与 `codex app-server` JSON-RPC 协议实测）**，确认本机 Node 版本、`codex` 路径和真实协议格式并写入 `docs/CODEX_PROTOCOL.md`，确认无误后直接推进 **Phase 1（MVP）** 的编码、单测和本地安装验证。
