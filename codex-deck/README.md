# Codex Deck

**Codex Deck** 是一个基于 Antigravity 官方 `sidecar.json` 规范的原生本地插件：在 Antigravity 桌面端内直接打开即可新建纯 **Codex CLI** 对话，**零主模型（Gemini）额度消耗**。

## 核心特性

- **零主模型消耗**：无需先在 Antigravity 主对话中触发模型或子代理；请求链路为 `Sidecar WebView -> 本地 Sidecar 服务 (127.0.0.1) -> 本机 codex CLI`。
- **复用本机订阅与配置**：直接继承 `~/.codex` 登录态与本机模型目录，支持动态读取模型及 `reasoningEffort`（`low` / `medium` / `high` / `xhigh` / `max` / `ultra`）。
- **双层 Provider 驱动**：
  - 主驱动：`codex app-server --listen stdio://`（JSON-RPC 2.0 流式输出、运行中交互式审批 Allow/Deny、运行中插话纠偏 `steer` 与中止）。
  - 自动降级：若当前环境无法握手 `app-server`，自动降级为 `codex exec --json` / `resume` 兼容模式。
- **Per-Thread Git Worktree 隔离**：
  - 为每个独立线程创建隔离 Worktree（存放于插件数据目录 `worktrees/`，不在业务仓库内污染隐藏目录），避免与 Antigravity 主对话同时修改同一仓库互相踩踏。
  - 内置实时改动列表与 Unified Diff 预览，支持安全合并回主分支（含主仓库脏状态保护）、导出 Patch 与一键清理 Worktree。
- **响应式双形态 UI**：兼容 Antigravity 右侧辅助窄栏（`< 720px` 抽屉式导航）与最大化宽屏（`>= 720px` 左侧项目线程树 + 右侧 Diff 抽屉），通过 `/preload.js` 自动继承宿主深浅色主题。

## 零侵入保证

- **不修改** Antigravity 客户端 `app.asar` 或安装包内任何二进制/资源文件。
- **不依赖** CDP 注入，**不修改** `agy-powertools` 目录或 `~/.gemini/config/config.json`。
- 运行时**零外部 npm 依赖**，完全基于 Node.js v22 内置 ESM 模块；HTTP 服务仅绑定 `127.0.0.1` 并通过 `x-sidecar-token` / `?token=` 常量时间校验鉴权。

## 前置条件

1. **Node.js >= 22**
2. **本机已安装 Codex CLI**（`codex --version` 可用，且已在需要 OpenAI 登录的场景完成 `codex login` 或配置好自定义 Provider）。

## 安装与启用

在仓库根目录执行：

```bash
npm run install-plugin
# 或直接运行：
node scripts/install.mjs
```

安装脚本会清理目标目录中的旧文件，并将运行时必需文件（`plugin.json`、`README.md`、`assets/`、`sidecars/codex-deck/`）同步至：

```text
~/.gemini/config/plugins/codex-deck/
```

如需自定义安装路径，可使用 `--target <path>`。

安装完成后：
1. 打开（或刷新）Antigravity 桌面端的 **Plugins** 管理页；
2. 找到 **Codex Deck** 并启用；
3. 在右侧辅助栏切换到 **Codex Deck** 视图，添加本地项目路径即可开始对话。

## 本地开发与测试

```bash
# 运行单元测试
npm test

# 独立启动本地开发服务（浏览器访问 http://127.0.0.1:43123/?token=dev-token）
npm run dev
```

## 卸载步骤

1. 在 Antigravity **Plugins** 页面停用 **Codex Deck**；
2. 运行卸载命令移除插件目录：

```bash
npm run uninstall-plugin
# 或：
node scripts/install.mjs --uninstall
```

3. 历史会话与隔离 Worktree 持久化保存在插件数据目录，卸载脚本默认保留以防误删。如需彻底清除数据，可手动删除：

```text
~/.gemini/antigravity/plugin_data/codex-deck/
```
