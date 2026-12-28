---
name: mmw-tools-setup
description: 配置或排查 Codex 中的 MMW Tools 单进程 MCP 适配器、工作区绑定、飞书登录与确认模式时使用。
---

# MMW Tools 的 Codex 设置

使用插件包中的 `install.mjs` 将单进程 `mmw-tools serve --adapter codex` 注册为标准 stdio MCP 服务。Codex 直接调用同一套核心工具与策略门禁，无需启动 DSH 宿主或第二层 MCP 子进程。

## 安装

1. 确认目标仓库工作区的绝对路径。不要把 `mmw-tools` 源码目录本身当成要管理的目标仓库。每个 MCP 实例绑定一个工作区；如需管理多个工作区，请使用不同的 `--name` 分别注册。
2. 定位 `install.mjs`：
   - **GitHub Release 预构建包**：解压后的 `<bundle>/install.mjs`（同级已包含自包含 `runtime/`，无需额外构建）。
   - **仓库本地 checkout**：`<repo>/adapters/codex/install.mjs`（需先完成 `packages/core` 与 `packages/mcp-runtime` 构建）。
3. 先做干跑核对计划：

   ```sh
   node <install.mjs 绝对路径> --workspace <目标仓库绝对路径> --dry-run
   ```

   核对返回的 Node 路径、`runtime/cli.js`（或 `dist/cli.js`）、`--adapter codex` 与工作区路径。需要独立状态目录或严格确认模式时，可追加 `--data-dir <绝对路径>` 或 `--confirm-mode elicitation-only`。
4. 确认无误后，去掉 `--dry-run` 执行注册。安装器通过 `codex mcp add` 写入配置并保留其他 Codex MCP 设置；Windows 下若 `codex` 是 npm `.cmd` shim，安装器会安全解析其中的 JS 入口并以 `shell: false` 启动，也可显式传 `--codex <codex.exe 绝对路径>`。
5. 新建 Codex 会话，使新注册的 MCP 工具进入工具列表。

## 飞书登录（方案 C）

支持两种等价方式：

- **CLI 登录**：在终端执行 `node <cli.js 绝对路径> login`（如需要可加 `--data-dir`、`--auth-url` 或 `--no-browser`），在浏览器完成飞书授权。
- **本机授权页引导**：在未登录状态下调用 `mmw_tools_status`，将工具返回的本机授权页地址交给用户在浏览器打开完成登录。

登录必须由用户本人完成：不要要求用户在聊天中粘贴 token，不要读取凭据文件，也不要把凭据内容回显给模型。

## 使用与确认门

1. 登录后先调用 `mmw_tools_status` 检查工作区模式（`managed` / `bootstrap` / `unmanaged` / `mismatch` / `unknown`），再调用 `select_repo` 绑定仓库。
2. 仓库 allowlist、denylist、分支前缀与 preflight 均由 `packages/core` 与 broker 强制执行；写操作默认要求 broker 写边界（`MMW_REQUIRE_BROKER_WRITES`）。不要尝试放宽配置或绕过拒绝。
3. 契约标记为需要人工确认的操作（见仓库 `contracts/REFERENCE.md`）在 Codex 中优先通过 form elicitation 确认；客户端未声明该能力时，默认模式（`auto`）降级到本机浏览器一次性确认页（`LoopbackWebConfirmPort`）。如需严格模式可传 `--confirm-mode elicitation-only`；如服务端已开启 `BROKER_REQUIRE_STRONG_CONFIRM`，可传 `--confirm-mode server`（或设 `MMW_CONFIRM_MODE=server`）走 `mmw-tools-auth` 浏览器强确认。
4. 具体业务流程仍按目标仓库的 `AGENTS.md` 与 `race-ops-ops` skill 执行。

## 排查

- 用 `codex mcp list` 和 `codex mcp get <服务名>` 检查注册配置。
- 移动了插件目录、升级了 Node 或更改了工作区后，重新运行 `install.mjs` 并新建会话。
- 退出登录可执行 `node <cli.js 绝对路径> logout` 或通过本机授权页操作。
