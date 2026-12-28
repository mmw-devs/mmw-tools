# MMW Tools — Codex 适配层

Status: living

本目录是 **MMW Tools** 的 Codex 平台薄适配层，只包含插件清单、安装器、引导 Skill 与说明文档；核心策略、工具实现、契约与单进程 MCP 运行时分别位于 [`packages/core/`](../../packages/core/) 与 [`packages/mcp-runtime/`](../../packages/mcp-runtime/)，整体架构见 [`docs/ADR-0002-MULTI-AGENT-ADAPTERS.md`](../../docs/ADR-0002-MULTI-AGENT-ADAPTERS.md)。

共享作业 Skill 的唯一源在仓库根 [`skills/race-ops-ops/SKILL.md`](../../skills/race-ops-ops/SKILL.md)，打包阶段由 [`scripts/package-adapters.mjs`](../../scripts/package-adapters.mjs) 打入发布产物，不在本目录保留第二份 Git 副本。

## 安装方式

### 方式一：GitHub Release 预构建包（推荐）

从仓库 GitHub Releases 下载 `mmw-tools-codex-v<version>.tar.gz` 并解压（内含自包含 `runtime/`、插件清单、安装器与共享 Skill，无需编译）：

```sh
tar -xzf mmw-tools-codex-v<version>.tar.gz
cd mmw-tools-codex-v<version>
node install.mjs --workspace /abs/path/to/target-repo --dry-run
node install.mjs --workspace /abs/path/to/target-repo
```

### 方式二：仓库本地 checkout

先构建核心包与独立 MCP 运行时，再运行安装器（安装器在找不到 `./runtime/cli.js` 时自动回退到 `../../packages/mcp-runtime/dist/cli.js`）：

```sh
node dsh-mmw-tools/node_modules/typescript/bin/tsc -p packages/core/tsconfig.json
(cd packages/mcp-runtime && pnpm install --frozen-lockfile && pnpm build)
node adapters/codex/install.mjs --workspace /abs/path/to/target-repo --dry-run
node adapters/codex/install.mjs --workspace /abs/path/to/target-repo
```

## `install.mjs` 参数

| 参数 | 说明 |
|---|---|
| `--workspace <abs-dir>` | 必填。绑定的目标仓库工作区绝对路径 |
| `--name <mcp-name>` | 可选。MCP 服务名，默认 `mmw-tools`；多工作区使用不同名称 |
| `--data-dir <abs-dir>` | 可选。独立状态目录（必须为绝对路径） |
| `--confirm-mode <mode>` | 可选。`auto`（默认）、`elicitation-only`、`web` 或 `server`（见 [ADR-0003](../../docs/ADR-0003-BROKER-SEPARATION-AND-STRONG-CONFIRM.md)） |
| `--auth-url <url>` | 可选。覆盖 auth core 地址 |
| `--broker-url <url>` | 可选。覆盖 broker 地址 |
| `--codex <path>` | 可选。显式指定 `codex` 可执行文件或受支持的 Windows npm `.cmd` shim |
| `--no-browser` | 禁止运行时自动打开浏览器 |
| `--dry-run` | 只打印 JSON 安装计划，不写入 Codex 配置 |

安装器通过 `codex mcp add` 注册 `node <cli.js> serve --adapter codex ...`，以 `shell: false` 调用外部命令。

## 飞书登录与人工确认

- **登录（方案 C）**：执行 `node <cli.js> login` 在浏览器完成飞书登录，或直接调用 `mmw_tools_status` 获取本机授权页地址。
- **人工确认**：契约标记 `requiresConfirmation` 的操作（见 [`contracts/REFERENCE.md`](../../contracts/REFERENCE.md)）在 `auto` 模式下优先使用 MCP form elicitation；若客户端不支持则回退到本机浏览器一次性确认页（`LoopbackWebConfirmPort`）。设置 `--confirm-mode elicitation-only` 可禁止回退；设置 `--confirm-mode server`（或环境变量 `MMW_CONFIRM_MODE=server`）可启用基于 `mmw-tools-auth` 浏览器会话的服务端强确认（`BrokerServerConfirmPort`）。

## 排查

- 检查实际注册项：`codex mcp list`、`codex mcp get <服务名>`。
- 诊断状态与工作区模式：`node <cli.js> status --workspace /abs/path/to/target-repo`。
- 退出登录并清理本地凭据：`node <cli.js> logout`。
- 更多引导见 [`skills/mmw-tools-setup/SKILL.md`](skills/mmw-tools-setup/SKILL.md)。
