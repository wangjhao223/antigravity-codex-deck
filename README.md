# Codex Deck

**Codex Deck** 是一个零侵入的 **Antigravity** 原生插件：在 Antigravity 桌面端左侧栏一键直达或右侧辅助栏中，直接与本机 **Codex CLI** 对话与编码，**零主模型（Gemini）额度消耗**，**零外部运行时 npm 依赖**。

---

## 核心特性（v0.2.0）

- **零主模型消耗 & 原生双入口**
  - 请求链路：`MCP App WebView (ui://codex-deck/app.html) -> 本地 Sidecar (127.0.0.1) -> 本机 codex app-server`。
  - 支持 Antigravity 左侧栏全局独立视图（`global`）与右侧辅助栏（`aux_pane`）一键打开，自动跟随宿主浅色/深色主题。
- **深度适配 Codex CLI（含 `0.179+` 新原语）**
  - 主驱动采用 `codex app-server --listen stdio://`（JSON-RPC 2.0 双向通信），不可用时自动降级 `codex exec --json` 兼容模式。
  - **动态设置与运行期模型目录合并**：实时读取 `config/read`、`model/list`、`permissionProfile/list`、`experimentalFeature/list`；在不改动用户 `~/.codex/models.json` 与 `~/.codex/config.toml` 模型配置的前提下，通过运行期覆盖解锁内置推理深度（如 `persistent`）与服务速率档位（Fast/Service Tier）。
  - **原生持续目标（Goals）与 CLI 设置**：支持 `/goal` 持续目标横幅/弹窗与 `/settings` 动态开关管理。
  - **交互式审批、模型提问与快捷回复**：支持命令/文件变更审批、模型多选项提问表单，以及任务运行中的快捷回复与即时插话纠偏（`turn/steer`）。
  - **运行中任务队列（Queue）与长任务完成提醒**：执行中可一键将后续指令「排入下一轮队列（`Alt+Enter`）」，当前轮完成后自动顺序触发（失败/中止时自动暂停队列保护）；长任务或后台会话完成提供柔和提示音、侧栏未读完成点、一键跳转 Toast 与静音开关。
  - **多侧边聊天（Side Chat / `/btw`）与子代理详情**：单主对话支持并发开启多个侧边聊天标签页，并独立切换模型与推理深度；右侧抽屉支持点击查看派生子代理的实时进度与完整历史。
  - **回合回退、持久化分叉与归档恢复**：支持按轮回退（`/undo`）、按轮创建持久化分支（`/fork`）、独立归档列表与一键恢复、以及动态扫描本机 `/` 斜杠命令与 `@` 工作区文件引用。
- **现代化浮岛工作台与专业代码审阅**
  - **浮岛极简布局**：圆角浮岛主画布与副面板、空对话垂直居中大输入框、靠右浅蓝胶囊用户消息、右侧回合跳转导轨（Turn Rail）、底部 30px 全局状态栏（含引擎状态、子代理弹层、上下文进度与 **缓存命中率** 明细）。
  - **IDE 左树右码 Diff 工作台**：宽屏自动分栏为「左可折叠目录树 + 右全高代码」，支持 Unified 单栏 / Side-by-Side 双栏切换、折行切换、大文件自动折叠、Worktree 隔离合并/导出 Patch/清理。
  - **一键源码直达与内置只读预览**：点击回复里的文件芯片（含 `:L12-45` 行号）或 Diff「预览」，优先尝试在 Antigravity 宿主侧栏打开源码，不可用时自动无缝回退到右侧内置语法高亮只读代码预览并定位高亮行号（内置敏感凭据与二进制文件拦截保护）。
  - **一键重启热重载**：前端零构建分域模块化（`public/styles/*.css` + `public/views/*.js`），一键重启 Sidecar 并原地热更新界面。

---

## 架构概览

```text
Antigravity Host
  ├── Left Sidebar / Aux Pane (MCP App iframe: ui://codex-deck/app.html)
  │     └── postMessage JSON-RPC Bridge (codex-deck/mcp/server.mjs)
  │           ├── ui/open-link  &  com.google.antigravity/toggle-aux-pane
  │           └── /api/* & SSE proxy (live disk bundle hot-reload)
  └── Local Sidecar Server (127.0.0.1, constant-time token auth)
        ├── server/http.mjs          HTTP API + SSE + static assets
        ├── server/orchestrator.mjs  Threads, Side Chats, Queue, Goals, Worktrees
        ├── server/file-preview.mjs  Safe read-only source preview
        ├── server/fs-picker.mjs     Native folder picker & OS URL opener
        ├── providers/codex-app-server.mjs  JSON-RPC stdio driver + model-catalog-sync
        └── public/
              ├── styles/00-tokens.css .. 80-responsive.css
              └── views/ui-helpers.js .. modals-view.js + app.js / diff.js / markdown.js / state.js / api.js
```

---

## 零侵入保证

- **不修改** Antigravity 本体（`app.asar`、客户端二进制或 `~/.gemini/config/config.json`）。
- **不修改** 用户本机 `~/.codex/models.json` 或 `~/.codex/config.toml` 中的自定义模型与供应商配置。
- **零外部运行时依赖**：仅使用 Node.js v22 标准库与零构建原生前端；HTTP 服务严格绑定 `127.0.0.1` 并鉴权。

---

## 环境要求

1. **Node.js >= 22**
2. **本机已安装 Codex CLI**（`codex --version` 可用，且已完成登录或自定义 Provider 配置）

---

## 安装与使用

在仓库根目录执行：

```bash
node codex-deck/scripts/install.mjs
```

安装脚本会将插件运行时文件同步至 `~/.gemini/config/plugins/codex-deck/`（支持 `--target <path>` 自定义目录）。

1. 打开 Antigravity **Plugins** 页面并启用 **Codex Deck**；
2. 点击左侧栏 **Codex Deck**（或在右侧辅助栏打开）；
3. 添加本地项目目录即可直接开启 Codex 对话。

> 后续本地修改前端或 Sidecar 后重新运行安装脚本，点击界面左下角的**重启**按钮即可热重载生效；仅修改 `mcp/server.mjs` 时需在 Plugins 页面开关一次插件。

---

## 本地开发与测试

```bash
# 运行全部单元测试与静态 UI 红线守卫（零外部依赖）
npm --prefix codex-deck test

# 独立启动本地开发服务（浏览器访问 http://127.0.0.1:43123/?token=dev-token）
npm --prefix codex-deck run dev
```

---

## 卸载

1. 在 Antigravity **Plugins** 页面停用 **Codex Deck**；
2. 执行卸载脚本移除运行时目录：

```bash
node codex-deck/scripts/install.mjs --uninstall
```

历史会话、上传附件与隔离 Worktree 持久化在 `~/.gemini/antigravity/plugin_data/codex-deck/`，卸载默认保留以防误删，需要彻底清理时可手动删除该目录。
