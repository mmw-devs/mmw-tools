# ADR-0002：多 Agent 平台适配架构（Core + Ports + Platform Adapters）

Status: target design

本文是跨模块架构决策提案，描述面向多个 Agent 平台的重构目标与约束。**阶段 1 至阶段 4（契约扩展、`packages/core`、`packages/mcp-runtime`、DSH 瘦身、Codex/Antigravity 适配与 GitHub Release 工作流）均已实现**；尚未实现的部分仅限下文“仍未实现”所列的后续演进项。现行使用方式见 [`README.md`](../README.md) 与各平台 README。

## 决策摘要

- **采用六边形架构（Core + Ports + Platform Adapters）**：将平台无关的业务策略、工具执行、认证与审计收口到 `packages/core`，将通用 stdio MCP 运行时、CLI 与可复用端口积木收口到 `packages/mcp-runtime`，各平台适配层只负责装配端口、清单与打包分发。
- **优先适配三个平台**：**DSH**、**Codex**、**Antigravity**；未来新增其他支持 MCP 的 Agent 平台时，复用同一套 Core 与契约。
- **消除 DSH 内部 MCP 子进程**：DSH 适配层改为进程内直调 `packages/core`，移除独立 `dsh-mmw-tools/mcp-server/` 子项目及跨进程环境变量/缓存同步漂移。
- **人工确认门按端口完全解耦**：Core 只读取契约标记决定是否需要确认并强制 Fail-Closed；各适配层自行装配确认端口实现（DSH 原生 `ask`、Codex 优先 form elicitation、Antigravity 本机浏览器确认页）。
- **飞书登录采用方案 C（CLI + 本机授权页引导）**：DSH 保留原有 Settings 面板；非 DSH 平台同时支持 CLI 登录与未登录时 MCP 返回本机授权页引导链接。
- **统一由本仓库 GitHub 发布管理**：通过单一版本源与 Git Tag 触发 Release 工作流，向各平台产出预构建自包含产物。
- **暂不迁移 `dsh-mmw-tools/` 目录路径**：在多平台适配重构完成前保留该目录名及 `git+https://...#path:/dsh-mmw-tools` 安装方式，待重构完成后再评估路径迁移。

## 1. 目标目录分层

```text
mmw-tools-auth/         # 飞书 OAuth、成员/角色与仓库注册表（服务端，维持不变）
contracts/              # 工具、角色、错误码契约唯一源
skills/                 # 共享作业 Skill 唯一源（Git 中仅保留一份 tracked markdown）

packages/
  core/                 # 平台无关内核：工具引擎、认证客户端、仓库注册表、策略门禁、
                        # 工作区模式判定、审计、脱敏、数据目录规则与 Ports 接口
  mcp-runtime/          # 单进程自包含 stdio MCP Server 工厂、CLI 与可复用端口积木

adapters/
  codex/                # Codex 适配层：端口装配、插件清单、安装器与引导 Skill
  antigravity/          # Antigravity 适配层：端口装配、plugin.json、mcp_config.json 与 rules 指针

dsh-mmw-tools/          # DSH 适配层（暂保留原路径）：Cordis 入口、React Settings 面板、
                        # 构建生成的自包含 lib/（不含重复源码或内部 mcp-server 子项目）
```

## 2. 核心与适配层解耦边界（Ports & Adapters）

### 2.1 抽象端口

`packages/core` 定义以下平台无关端口（SPI），不依赖任何宿主 SDK 或 UI 框架：

- `WorkspacePort`：向 Core 报告当前会话的工作目录。
- `ConfirmationPort`：对契约标记为需要人工确认的操作发起确认请求，返回明确批准、拒绝或不可用状态。
- `AuthUiPort`：向操作者提供登录引导信息（面板入口、CLI 命令或本机授权页 URL）。
- `LoggerPort`：结构化日志输出（经统一脱敏处理）。

### 2.2 统一执行管线

所有工具调用统一经过 Core 的 `ExecutionPipeline`：

```text
WorkspacePort
  → PolicyGate（按 toolId.operationId 判权）
  → ConfirmationPort（仅当契约 requiresConfirmation 为真）
  → Post-Confirm Recheck（确认返回后复核权限、会话与仓库状态）
  → Tool Executor
  → Audit
```

- **Fail-Closed 策略**：需要确认的操作若未注入 `ConfirmationPort` 或未获得明确批准，一律拒绝。拟在 [`contracts/ERRORS.md`](../contracts/ERRORS.md) 扩展稳定错误码 `[mmw_confirmation_required]` 与 `[mmw_confirmation_denied]`（尚未实现）。
- **确认后复核**：防止在等待人类确认期间角色被撤销、登录失效或仓库状态变化。
- **真正边界不变**：本地确认门仍是防误操作的人机交互层，服务端权限、角色、分支归属与 base 分支契约校验继续由 `mmw-tools-auth` 与 broker 负责。

### 2.3 三平台端口装配策略

| 平台 | `ConfirmationPort` | `WorkspacePort` | 飞书登录（`AuthUiPort`） | 接入方式 |
|---|---|---|---|---|
| **DSH** | `DshAskConfirmPort`（原生 `tools/pre-execute` `{ kind: "ask" }`） | `DshWorkspacePort`（`ctx.workingDirectory`） | 保留 Settings → MMW Tools React 面板 | 进程内直调 `packages/core`，构建产物打入 `dsh-mmw-tools/lib/` |
| **Codex** | 优先 `McpElicitationConfirmPort`（form elicitation）；客户端未声明该能力时默认降级至 `LoopbackWebConfirmPort`，并支持 `--confirm-mode=elicitation-only` 严格模式 | `McpWorkspacePort`（显式 `--workspace` / MCP `roots` / 启动 `cwd`） | `mmw-tools login` CLI + 未登录时 MCP 返回本机授权页链接 | 单进程 `packages/mcp-runtime`（stdio MCP） |
| **Antigravity** | `LoopbackWebConfirmPort`（本机浏览器确认页），并附带标准 MCP 工具 `annotations` | `McpWorkspacePort`（显式 `--workspace` / MCP `roots` / 启动 `cwd`） | `mmw-tools login` CLI + 未登录时 MCP 返回本机授权页链接 | 插件 `mcp_config.json` 指向单进程 `packages/mcp-runtime`（stdio MCP） |

### 2.4 可复用积木（`packages/mcp-runtime`）

- **单进程 MCP Server**：将仓库绑定、状态、上下文准备与所有仓库/PR 工具收敛在同一个 stdio 进程中，消除双层 MCP 进程与冷启动等待。
- **CLI 入口**：提供 `mmw-tools login` / `logout` / `status` / `serve` 命令，支撑方案 C 登录与脱离宿主 UI 的运维诊断。
- **`LoopbackWebService`**：只监听本机随机端口、带同源与 CSRF 防护的本地 HTTP 服务，供飞书登录引导页与浏览器确认页共用。
- **`LoopbackWebConfirmPort`（混合交互模式）**：
  - 默认尝试自动拉起系统浏览器打开一次性确认页并做短同步等待；
  - 若在无桌面环境、拉起失败或超出短等待窗口尚未点击，则优雅返回一次性确认链接与票据说明，避免短超时 MCP 客户端报错；
  - 确认票据绑定具体操作、参数哈希、仓库、目标 PR 与短 TTL，且单次消费；用户在浏览器确认后重试同一调用即可通过核验并继续执行。
- **未来演进（Phase 2，尚未实现）**：如需补齐“本地进程可读取写凭据绕过本地确认弹窗”的安全缺口，可在 broker / 飞书侧新增服务端强确认，并以新的 `BrokerServerConfirmPort` 接入，无需改动 Core 或现有平台适配层。

### 2.5 DSH 适配层瘦身

- 现有 `dsh-mmw-tools/` 将重构为薄适配层：仅保留 Cordis `apply()`、React Settings 面板、`systemPrompt` 与 Skill 注册，以及 `mcp__mmw-tools__*` 兼容映射。
- 所有业务工具改为进程内直调 `packages/core`，不再 spawn `dsh-mmw-tools/mcp-server/` 子进程，消除 `MMW_REPOS` 跨进程同步与双份常量/工具实现。
- 构建阶段将 `packages/core` 与共享 Skill 一并打包进 `dsh-mmw-tools/lib/`（作为生成物提交，继续由 CI 校验与源码一致），维持 `#path:/dsh-mmw-tools` 零构建安装体验。

## 3. SSOT 原则与唯一真源收口

本架构严格遵守 [`docs/DOCUMENTATION.md`](DOCUMENTATION.md) 与 [`docs/TOOL-NAMING.md`](TOOL-NAMING.md)。为防止多平台放大漂移，以下每一类事实只允许存在一个真源：

| 事实类别 | 唯一真源（SSOT） | 消费 / 生成方式 | CI 守卫 |
|---|---|---|---|
| 工具、operation、角色、`requiresConfirmation` | [`contracts/tools.json`](../contracts/tools.json) + [`contracts/roles.json`](../contracts/roles.json) | 生成 `contracts/REFERENCE.md` 与 golden 路由表；Core 直接消费/校验操作索引，禁止硬编码 `endsWith(...)` 判断确认 | `scripts/check-contracts.mjs` |
| 稳定错误码 | [`contracts/ERRORS.md`](../contracts/ERRORS.md) + Core 错误码常量 | Core 与各适配层统一引用 | 单元测试 + `doc-impact` |
| 核心业务与执行管线 | `packages/core/src/**` | DSH 进程内直调并 bundle 进 `dsh-mmw-tools/lib/`；Codex / Antigravity 经 `packages/mcp-runtime` 调用 | 全量测试 + 提交产物一致性检查 |
| 仓库列表与写规则 | `mmw-tools-auth` 注册表 + 仓库 base 分支 `.dsh-mmw-tools.yaml` | Core 运行时从 auth-core / broker 刷新；新适配层不镜像本地规则（仅 DSH 保留旧 `cordis.patch.yml` 兼容读取） | 集成测试 |
| 共享作业 Skill | 根 `skills/race-ops-ops/SKILL.md`（Git 中唯一一份） | DSH 构建期内联进 `lib/`；Codex / Antigravity 打包期打入 Release 产物，不在 Git 提交多份副本 | `scripts/doc-impact.mjs` + 打包检查 |
| 版本号 | 根 `package.json` | 统一校验各子包与各平台 `plugin.json` 一致，避免再次出现版本常量漂移 | 扩展现有一致性检查脚本 |
| 文档归属与规则 | [`scripts/doc-map.json`](../scripts/doc-map.json) | 叙事文档与 Antigravity `rules/AGENTS.md` 只写指针与纪律，不复制易漂移事实 | `scripts/doc-impact.mjs` + `scripts/check-docs.mjs` |

命名规则保持不变：仓库不进工具名，授权与审计键始终是 `toolId.operationId`，服务器前缀由宿主决定。

## 4. 备选方案与否决理由

### 4.1 否决：让其他平台反向模拟 DSH 宿主 API（`origin/codex/mmw-tools-compat` 路线）

远端分支 `origin/codex/mmw-tools-compat`（commit `2d2ef57`）通过实现一个模拟 DSH 宿主层加载原 `apply(ctx, config)` 来兼容 Codex。否决将该路线作为长期多平台底座的原因如下：

1. **架构方向倒置**：每新增一个平台都要维护或背负一套 DSH 宿主模拟层，而不是让 DSH 退化为众多薄适配层之一。
2. **双层 MCP 进程开销**：运行链路为“客户端 → 外层兼容 MCP → 内层旧 MCP 子进程”，冷启动耗时显著增加且生命周期管理复杂。
3. **强绑 `elicitation.form`**：在未声明 form elicitation 的客户端（如 Antigravity）上直接拒绝确认操作，无法覆盖目标三平台。

但该分支中经过验证的高价值设计与资产将在后续阶段吸收复用：

- `MMW_TOOLS_DATA_DIR` 可配置独立状态目录规则（`data-dir`）；
- `MMW_REQUIRE_BROKER_WRITES=1` 强制走 broker 写代理、禁止回退本地凭据的安全开关；
- 本机随机端口、带同源与 CSRF 防护的本地飞书登录页安全模式（升级为 `LoopbackWebService` 供登录与确认共用）；
- Codex `.codex-plugin/plugin.json`、`.agents/plugins/marketplace.json`、安装引导 Skill 以及 stdio 管道关闭清理（`stdin` `end` / `EPIPE`）与测试思路。

### 4.2 否决：将旧 `dsh-mmw-tools/mcp-server/` 直接暴露给外部平台

旧 MCP 子进程是无状态执行器，缺少 `select_repo`、策略门禁、工作区守卫、token 续期与人工确认，直接暴露会绕过关键安全边界。

### 4.3 否决：按平台复制独立业务实现或复制多份 Skill / 契约

会直接破坏 SSOT，导致规则、权限、错误码与版本在多平台间持续漂移，维护成本随平台数量线性增长。

## 5. GitHub 发布管理方案

- **单一版本与 Tag**：由根 `package.json` 维护统一版本号，通过 `vX.Y.Z` Tag 触发 GitHub Actions Release 工作流。
- **跨平台验证前提**：Release 必须基于现有 CI 矩阵（`ubuntu-latest`、`macos-latest`、`windows-latest`）全绿，覆盖大小写不敏感路径、符号链接与 shell/`PATH` 差异。
- **发布产物**：
  - **DSH**：继续在仓库内维护由源码构建出的 `dsh-mmw-tools/lib/`，保持现有 `git+https://github.com/mmw-devs/mmw-tools.git#path:/dsh-mmw-tools` 安装兼容；
  - **Codex**：GitHub Release 附带预构建自包含 tarball（运行时、插件清单、`install.mjs` 与共享 Skill），用户无需手工编译；
  - **Antigravity**：GitHub Release 附带预构建自包含 tarball（`plugin.json`、`mcp_config.json`、运行时、共享 Skill 与精简 `rules/AGENTS.md`），解压或脚本安装即可启用。

## 6. 分阶段实施计划与尚未实现清单

以下所有阶段目前均**尚未实现**：

1. **阶段 1（契约与核心抽离）**：在 `contracts/tools.json` 补充 `requiresConfirmation`，按需在 `contracts/ERRORS.md` 补充确认拒绝码；建立 `packages/core`（合并原宿主与 MCP 侧共享逻辑，吸收 `data-dir` 与 `MMW_REQUIRE_BROKER_WRITES`），定义 Ports 接口与 `ExecutionPipeline`，并将根 `skills/race-ops-ops/SKILL.md` 收口为唯一源。
2. **阶段 2（通用 MCP 运行时与 CLI）**：实现 `packages/mcp-runtime`，提供单进程 stdio MCP Server、`mmw-tools` CLI（`login`/`logout`/`status`/`serve`）、`LoopbackWebService`、`LoopbackWebConfirmPort`（混合交互模式）、`McpElicitationConfirmPort` 与 `McpWorkspacePort`。
3. **阶段 3（DSH 适配层瘦身）**：将 `dsh-mmw-tools/` 重构为进程内直调 `packages/core` 的薄适配层，移除 `dsh-mmw-tools/mcp-server/`，将 `packages/core` 与共享 Skill 构建进 `dsh-mmw-tools/lib/`，跑通全部 DSH 回归测试。
4. **阶段 4（Codex / Antigravity 适配与发布流）**：落地 `adapters/codex/`（吸收复用远端分支的清单、marketplace 与引导 Skill）、`adapters/antigravity/`（`plugin.json`、`mcp_config.json` 与指针型 `rules/AGENTS.md`），更新 CI 矩阵与 GitHub Release 工作流。
5. **后续（独立议题）**：评估 `dsh-mmw-tools/` 目录路径迁移与 Phase 2 broker 服务端强确认（`BrokerServerConfirmPort`）。

## 实现进度

### 阶段 1 已完成（2026-12-28）

- 契约扩展：在 [`contracts/tools.schema.json`](../contracts/tools.schema.json) 与 [`contracts/tools.json`](../contracts/tools.json) 中为 `pr_close`、`pr_review`、`pr_merge` 声明 `requiresConfirmation: true`；在 [`contracts/ERRORS.md`](../contracts/ERRORS.md) 登记 `mmw_confirmation_required` 与 `mmw_confirmation_denied`；同步更新 [`contracts/FIELDS.zh-CN.md`](../contracts/FIELDS.zh-CN.md) 与 [`contracts/README.md`](../contracts/README.md)。
- 单一生成器扩展：[`scripts/check-contracts.mjs`](../scripts/check-contracts.mjs) 新增 `requiresConfirmation` 校验、[`contracts/REFERENCE.md`](../contracts/REFERENCE.md) 的 `Confirm` 列，以及面向核心层的生成物 `packages/core/src/contract/tools-catalog.generated.ts`。
- 根版本源与平台无关内核：新增根 `package.json` 与零第三方运行时依赖的 `packages/core/`（含 `constants`、`errors`、`contract/catalog`、4 个 Ports SPI 接口、统一 `redaction`/`data-dir`/`audit`/`run-context`、`auth`、`gate`（由契约派生 `PolicyGate`）、`repo`（吸收 `MMW_REQUIRE_BROKER_WRITES` 与 `brokerWriteEnabled` 强制检查及全部仓库/PR 工具与 `schemas`）、`MmwRuntime` 统一执行管线（含 Fail-Closed 确认门与确认后复核））及其单元测试套件。
- 现有 `dsh-mmw-tools/` 与共享 Skill 暂未改动，以保持阶段 1 对 DSH 零破坏。

### 阶段 2 已完成（2026-12-28）

- 新增 `packages/mcp-runtime/`（单进程自包含 stdio MCP 运行时 + `mmw-tools` CLI，无内部 MCP 子进程）。
- 安全本机 Web 底座：`LoopbackWebService` 仅监听 `127.0.0.1:0`，强制校验单 `Host`、loopback 地址、`Sec-Fetch-Site`、`Origin`、恒定时间 `x-mmw-csrf`、严格 JSON body 与每请求 nonce CSP，同时承载飞书登录页与一次性人工确认页（票据绑定 `sessionId`、`operationId`、`repo` 与规范化参数 SHA-256 指纹，原子消费防重放）。
- 可复用端口积木：`LoopbackWebConfirmPort`（混合交互模式：同步短等待 + 超时返回确认链接与票据）、`McpElicitationConfirmPort`（支持 `elicitation.form` 时内联确认，否则按配置降级或严格拒绝）、`McpWorkspacePort`（显式 `--workspace` / MCP `roots` / fallback `cwd`）与 `CliAndWebAuthUiPort`（方案 C）。
- 单进程 MCP Server 工厂 `createMmwMcpServer`（`ajv` 输入校验、标准 MCP `annotations`、会话身份自生成、`roots` 动态刷新与 stdio 退出清理）、独立装配工厂 `createStandaloneServer`（始终强制 `feishuEnabled`、`workspaceGuardEnabled`、`requireBrokerWrites`）与 `mmw-tools` CLI（`login` / `logout` / `status` / `serve`）。
- 完成 `LoopbackWebService`、混合确认端口、elicitation 端口、真实 `InMemoryTransport` MCP 端到端与 CLI 登录/状态/退出测试套件。

### 阶段 3 已完成（2026-12-28）

- 共享 Skill 收口：将 `race-ops-ops/SKILL.md` 迁至根 [`skills/race-ops-ops/SKILL.md`](../skills/race-ops-ops/SKILL.md)（Git 中唯一一份 tracked markdown），由 `dsh-mmw-tools/scripts/build-host.mjs` 构建期生成 `dsh-mmw-tools/lib/bundled-skills.js` 供 DSH 注册。
- DSH 瘦身为薄适配层：`dsh-mmw-tools/` 改为进程内直调 `@mmw-devs/mmw-tools-core`（不再 spawn 内部 MCP 子进程、移除 `@modelcontextprotocol/sdk` 运行时依赖、删除整个 `dsh-mmw-tools/mcp-server/` 与 `src/` 中的重复核心模块），并由 `build-host.mjs` 将 `packages/core/dist` 打入 `lib/core/`，保持 `#path:/dsh-mmw-tools` 零构建自包含安装。
- 回归测试迁移：将原 `mcp-server/tests/` 中的纯业务逻辑测试（`guard`、`pr-preview`、`contract-gate`、`repo-status`、`broker-read`、`pr-gh-free`）迁入 `packages/core/tests/`。
- 单一版本与命名守卫：扩展 `dsh-mmw-tools/scripts/check-namespace-consistency.mjs`，在 CI 中强制校验根 `package.json`、`packages/core`、`CORE_VERSION`、`packages/mcp-runtime` 与 `dsh-mmw-tools` 版本一致。
- CI 与文档地图更新：[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) 已接入 `packages/core` 与 `packages/mcp-runtime` 构建测试，移除已删除的 `mcp-server` 子项目步骤；[`scripts/doc-map.json`](../scripts/doc-map.json) source globs 已迁移至新源码路径。

### 阶段 4 已完成（2026-12-28）

- Codex 适配层：新增 [`adapters/codex/`](../adapters/codex/)（`.codex-plugin/plugin.json`、零依赖 `install.mjs`、引导 Skill [`skills/mmw-tools-setup/SKILL.md`](../adapters/codex/skills/mmw-tools-setup/SKILL.md) 与 [`README.md`](../adapters/codex/README.md)）及根 [`.agents/plugins/marketplace.json`](../.agents/plugins/marketplace.json)，吸收原 `origin/codex/mmw-tools-compat` 的清单与安装器设计，指向单进程 `packages/mcp-runtime`。
- Antigravity 适配层：新增 [`adapters/antigravity/`](../adapters/antigravity/)（仅含合法顶层字段的 `plugin.json`、`mcp_config.json` 模板、无 frontmatter 指针型 `rules/AGENTS.md`、零依赖 `install.mjs` 与 [`README.md`](../adapters/antigravity/README.md)）。
- 自包含打包与版本守卫：新增 [`scripts/package-adapters.mjs`](../scripts/package-adapters.mjs)（输出无软链接、含根 `skills/race-ops-ops/SKILL.md` 副本、排除 `typescript`/`@types` 的自包含运行时包，并执行 `--version` 冒烟校验与可选 `.tar.gz` + `SHA256SUMS.txt` 归档）；修复了 macOS 符号链接路径下 `cli.js` / `install.mjs` 入口判断的 `realpathSync` 兼容问题；扩展 `dsh-mmw-tools/scripts/check-namespace-consistency.mjs` 覆盖 Codex / Antigravity 清单与 marketplace。
- 自动化测试与发布流：新增 `adapters/tests/adapters.test.mjs` 并接入 [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) 三端矩阵；新增 [`.github/workflows/release.yml`](../.github/workflows/release.yml) 由 `vX.Y.Z` tag 驱动验证与 GitHub Release 发布。

### 仍未实现

- 以下后续项已转入 [`ADR-0003`](ADR-0003-BROKER-SEPARATION-AND-STRONG-CONFIRM.md) 独立推进：
  - 评估 `dsh-mmw-tools/` 目录路径迁移与 `broker/` 拆离（1A）；
  - broker / 飞书侧服务端强确认（`BrokerServerConfirmPort`，2A）。
