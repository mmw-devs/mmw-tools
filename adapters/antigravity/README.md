# MMW Tools — Antigravity 适配层

Status: living

本目录是 **MMW Tools** 的 Antigravity 插件薄适配层，只包含 [`plugin.json`](plugin.json)、[`mcp_config.json`](mcp_config.json) 模板、精简规则指针 [`rules/AGENTS.md`](rules/AGENTS.md) 与安装脚本 [`install.mjs`](install.mjs)；核心策略、工具与单进程 MCP 运行时位于 [`packages/core/`](../../packages/core/) 与 [`packages/mcp-runtime/`](../../packages/mcp-runtime/)，架构决策见 [`docs/ADR-0002-MULTI-AGENT-ADAPTERS.md`](../../docs/ADR-0002-MULTI-AGENT-ADAPTERS.md)。

共享作业 Skill 的唯一源在仓库根 [`skills/race-ops-ops/SKILL.md`](../../skills/race-ops-ops/SKILL.md)，打包阶段由 [`scripts/package-adapters.mjs`](../../scripts/package-adapters.mjs) 打入 Release 产物，安装时由 `install.mjs` 复制进目标插件目录，不在本目录保存第二份 Git 副本。

## 安装方式

### 方式一：GitHub Release 预构建包（推荐）

从仓库 GitHub Releases 下载 `mmw-tools-antigravity-v<version>.tar.gz` 并解压：

```sh
tar -xzf mmw-tools-antigravity-v<version>.tar.gz
cd mmw-tools-antigravity-v<version>
node install.mjs --dry-run
node install.mjs
```

### 方式二：仓库本地 checkout

先构建 `packages/core` 与 `packages/mcp-runtime`，再运行安装器（默认安装到 `~/.gemini/config/plugins/mmw-tools`，绝不直接读写 `~/.gemini/config/config.json`）：

```sh
node dsh-mmw-tools/node_modules/typescript/bin/tsc -p packages/core/tsconfig.json
(cd packages/mcp-runtime && pnpm install --frozen-lockfile && pnpm build)
node adapters/antigravity/install.mjs --dry-run
node adapters/antigravity/install.mjs
```

## `install.mjs` 参数

| 参数 | 说明 |
|---|---|
| `--target <abs-dir>` | 可选。插件安装目录，默认 `~/.gemini/config/plugins/mmw-tools` |
| `--workspace <abs-dir>` | 可选。显式绑定工作区绝对路径（Antigravity 全局插件默认 `cwd` 为插件目录且不发送 MCP `roots`，受管仓库推荐显式指定） |
| `--data-dir <abs-dir>` | 可选。独立状态目录（必须为绝对路径） |
| `--auth-url <url>` | 可选。覆盖 auth core 地址 |
| `--broker-url <url>` | 可选。覆盖 broker 地址 |
| `--no-browser` | 禁止运行时自动打开浏览器 |
| `--dry-run` | 只打印 JSON 安装计划，不写入目标目录 |

安装完成后，在 Antigravity 的 **Customizations / Plugins** 页面确认并启用该插件（若 UI 缓存未刷新，刷新或重启桌面端即可）。

## Antigravity 运行行为与 `--workspace` 绑定

- **MCP 服务命名**：Antigravity 会自动为插件 MCP 服务添加 `<pluginName>_<serverKey>` 前缀。模板 [`mcp_config.json`](mcp_config.json) 使用 key `"mcp"`，因此实际注册的服务名为 `mmw-tools_mcp`（避免出现 `mmw-tools_mmw-tools`）。
- **默认 `cwd` 与 `unmanaged`**：Antigravity 启动全局插件的 MCP 服务时，默认 `cwd` 为插件安装目录且不通过 MCP `roots` 传递当前打开的工作区。未显式传 `--workspace` 时，`mmw_tools_status` 会按 fail-closed 规则报告 `unmanaged`。
- **绑定受管仓库示例**：
  - 已有本地 checkout（仓库已注册且含 `.dsh-mmw-tools.yaml`）：
    ```sh
    node install.mjs --workspace /path/to/<repo>
    ```
  - 隔离的 `bootstrap` 目录（先绑定，再在会话内调用 `select_repo` 与 `repo_clone` 初始化）：
    ```sh
    node install.mjs --workspace "$HOME/.mmw-tools/workspaces/<owner>/<repo>"
    ```
- **配置热重载**：直接修改已安装插件目录下的 `mcp_config.json`（如增删或切换 `--workspace`）后，Antigravity 会自动热重载对应的 MCP 服务，无需重启桌面端。

## 飞书登录与人工确认

- **登录（方案 C）**：执行 `node <cli.js> login` 在浏览器完成飞书登录，或调用 `mmw_tools_status` 获取本机授权页地址。
- **人工确认**：契约标记 `requiresConfirmation` 的操作（见 [`contracts/REFERENCE.md`](../../contracts/REFERENCE.md)）通过 `LoopbackWebConfirmPort` 混合模式处理：短同步等待浏览器点击；若超时或无法拉起浏览器，则返回 `[mmw_confirmation_required]` 与本机一次性确认 URL，用户点击确认后重试相同调用即可继续执行。
- **规则指针**：[`rules/AGENTS.md`](rules/AGENTS.md) 仅包含精简的行为纪律与指针，不复制易漂移事实。
