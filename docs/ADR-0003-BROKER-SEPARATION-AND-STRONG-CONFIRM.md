# ADR-0003：Broker 服务拆离与服务端强确认（`BrokerServerConfirmPort`）

Status: target design

本文是跨模块架构决策提案，覆盖 [`ADR-0002`](ADR-0002-MULTI-AGENT-ADAPTERS.md) 遗留的两个独立议题：**决策 1A（`dsh-mmw-tools/` 与 `broker/` 两步拆离）** 与 **决策 2A（基于 `mmw-tools-auth` 浏览器会话的服务端强确认）**。**决策 1A 第 1 步与决策 2A 前后端均已实现**；尚未实现的部分仅限下文“仍未实现”所列的后续项。

## 决策摘要

- **决策 1A（两步拆离 `dsh-mmw-tools/`）**：
  - **第 1 步（本分支实施）**：将全平台共用的服务端 `dsh-mmw-tools/broker/` 提取为顶层 `mmw-tools-broker/`，与 `mmw-tools-auth/` 并列，对现有 DSH `#path:/dsh-mmw-tools` 安装方式零破坏。
  - **第 2 步（延后至 `v0.11.0`，本分支不实施）**：将 DSH 适配层迁至 `adapters/dsh/`，并将 `LICENSE` 提至仓库根、解耦 `scripts/package-adapters.mjs` 对 `dsh-mmw-tools/node_modules/typescript` 的引用。
- **决策 2A（基于 `mmw-tools-auth` 浏览器会话的服务端强确认）**：
  - 复用 `mmw-tools-auth` 已有的飞书 H5 浏览器会话（`HttpOnly` Cookie `mmw_session` + `Origin` + CSRF，绝不写入本机 `0600` 文件）承载人工确认挑战；
  - 由 [`contracts/tools.json`](../contracts/tools.json) 的 `requiresConfirmation: true` 驱动（单一真源：`pr_merge`、`pr_close`、`pr_review`）；
  - broker 执行高危写操作前通过服务间共享密钥向 auth-core 原子校验并单次消费确认记录，绑定 `memberId`、`repo`、`operationId` 与规范化参数 SHA-256 指纹（`paramsHash`）；
  - 通过环境变量 `BROKER_REQUIRE_STRONG_CONFIRM` 支持灰度切换（`false` / `merge` / `all`，`"true"` 等价 `"all"`，默认 `false` 以确保零停机升级）；
  - 客户端在 `packages/core` 提供 `BrokerServerConfirmPort`（沿用短同步轮询 + 超时返回 HTTPS 确认链接的混合模式），经 `--confirm-mode server` 或 `MMW_CONFIRM_MODE=server` 装配，DSH / Codex / Antigravity 三平台通用。

## 1. 决策 1A：Broker 拆离与 DSH 目录迁移

### 背景与问题

`dsh-mmw-tools/` 当前混放了 DSH 客户端薄适配层与全平台共用的服务端 `broker/`，导致：

- 目录归属误导维护者（broker 已同时服务 DSH、Codex 与 Antigravity）；
- `broker/` 运行时辅助模块 `github-app.js` 的加载路径隐式耦合 DSH 内部 `lib/` 结构。

### 目标布局与步骤

- **第 1 步（本分支）**：
  - `git mv dsh-mmw-tools/broker mmw-tools-broker`；
  - `mmw-tools-broker/core.mjs` 与 `scripts/whoami.mjs` 统一按 `packages/core/dist/auth/github-app.js` → `lib/core/auth/github-app.js` → `lib/auth/github-app.js` 顺序加载，兼容本地源码、新部署与线上历史 `/opt/race-ops-broker`；
  - 从 `dsh-mmw-tools/package.json` 的 `test` / `check` 移除 broker 测试，在 CI 与 Release 工作流中增加独立 `Test broker` 步骤；
  - 本机状态文件名、插件 ID `mmw-tools`、`.dsh-mmw-tools.yaml` 与线上 `/opt/race-ops-broker` 均保持不变。
- **第 2 步（`v0.11.0`，尚未实现）**：
  - 评估并迁移 `dsh-mmw-tools/` → `adapters/dsh/`，同步更新 git 安装文档为 `#path:/adapters/dsh`；
  - 将 `LICENSE` 提至仓库根，消除 `scripts/package-adapters.mjs` 对 `dsh-mmw-tools/` 的路径依赖。

### 否决的备选方案

- **否决 1B（永久保留 `dsh-mmw-tools/` 与 `broker/` 现状）**：仅拆 broker 可解决服务端职责混淆，但长期来看 DSH 适配层仍未与 `adapters/codex/`、`adapters/antigravity/` 对齐。
- **否决 1C（一次性原子迁移 `dsh-mmw-tools/` → `adapters/dsh/`）**：会在当前重构刚合并阶段立即破坏已有 `#path:/dsh-mmw-tools` 安装入口，回滚与切换成本偏高。

## 2. 决策 2A：Broker 服务端强确认

### 背景与威胁模型

此前 `POST /v1/write/pr_merge/approval` 与 `/v1/write/pr_merge` 共用本机 `0600` 文件里的 `X-MMW-Feishu-Token`，任何能读该文件的本机进程均可自签 approval 并合并 PR；同时 `pr_close` 与 `pr_review` 在 broker 侧尚无独立确认门。

要真正闭合这个缺口，人工批准必须来自 **Agent 与本机文件系统无法接触的人类独立会话通道**。

### 设计要点

1. **SSOT 驱动**：`mmw-tools-auth/src/policy.mjs` 直接读取 `contracts/tools.json` 的 `requiresConfirmation` 标记，暴露 `requiresConfirmation(fullId)`，拒绝为非受控操作创建确认挑战。
2. **auth-core 确认挑战存储与接口**：
   - SQLite 新增 `confirmations` 表（存储 `confirmationId` 的 SHA-256 哈希、成员、仓库、操作、可选 PR 号、规范化 `paramsHash`、脱敏摘要、状态与时间戳）；`login_tx` 安全迁移新增受限相对跳转字段 `next_path`（仅允许匹配 `/^\/confirm\/[A-Za-z0-9_-]{16,128}$/`）。
   - 插件 token 接口（`Authorization: Bearer`）：`POST /v1/confirmations` 创建、`GET /v1/confirmations/:id` 轮询状态。
   - 人类浏览器接口（`HttpOnly` `mmw_session` Cookie + `Origin` + `x-csrf-token`，严禁接受插件 token）：`GET /confirm/:id`（未登录时跳转飞书登录并回跳）、`GET /api/confirmations/:id`、`POST /api/confirmations/:id/decision`；批准前再次核对该成员在对应仓库仍拥有该 operation 授权，且禁止替他人批准。
   - 服务间核销接口（`X-MMW-Broker-Secret`，恒定时间校验）：`POST /v1/confirmations/:id/consume`，在事务内校验状态为 `approved`、未过期且 `memberId` / `repo` / `operationId` / `paramsHash` 全部匹配后，原子置为 `consumed`（单次消费防重放）。
3. **参数指纹一致化**：`packages/core` 与 `mmw-tools-broker` 使用完全一致的规范化 JSON + SHA-256 十六进制函数 `computeConfirmParamsHash(operationId, params)`。
4. **broker 灰度强制门禁**：
   - `BROKER_REQUIRE_STRONG_CONFIRM` 支持 `false`（默认）、`merge`（仅强制 `pr_merge`）、`all` / `true`（强制 `pr_merge`、`pr_close`、`pr_review`）。
   - 当操作命中强制范围，或调用方显式携带 `confirmation_id` 时，broker 在执行 GitHub 写操作前必须通过 `/v1/confirmations/:id/consume`；失败关闭（缺凭据返回 `412 confirmation-required`，未配置共享密钥返回 `503 strong-confirm-unconfigured`，非飞书身份返回 `403 strong-confirm-requires-feishu`）。
5. **客户端 `BrokerServerConfirmPort`**：
   - 在 `packages/core` 实现并复用 `FeishuAuth` 当前 token（不重复读盘）；
   - 按 `${sessionId}:${repo}:${operationId}:${paramsHash}` 缓存待决确认 ID；短同步轮询窗口内批准则返回 `{ status: "approved", confirmationId }`，超时则返回 `{ status: "required", url, ticketId, reason }`；
   - `MmwRuntime` 将批准得到的 `confirmationId` 透传给 `pr_merge` / `pr_close` / `pr_review` 的 broker 写请求；
   - `packages/mcp-runtime` 与 `adapters/codex/install.mjs` 新增 `--confirm-mode server`（支持环境变量 `MMW_CONFIRM_MODE=server`）。

### 否决的备选方案

- **否决 2B（飞书机器人交互卡片回调作为首期唯一通道）**：需额外申请飞书机器人与公网事件回调权限，运维成本高；可作为 2A 落地后的可选第二确认通道。
- **否决 2C（仅在 DSH 宿主侧引入 host-only secret）**：无法覆盖 Codex 与 Antigravity，违背多平台一致安全边界。

## 3. 尚未实现清单

- **决策 1A 第 2 步（`v0.11.0`）**：`dsh-mmw-tools/` 迁至 `adapters/dsh/`、`LICENSE` 上移至仓库根、解耦打包脚本对 `dsh-mmw-tools/node_modules/typescript` 的引用。
- **可选增强（2B）**：飞书机器人交互卡片作为第二确认通道。

## 实现进度

### 决策 1A 第 1 步已完成（2026-12-28）

- 已将 `dsh-mmw-tools/broker/` 移至顶层 [`mmw-tools-broker/`](../mmw-tools-broker/)，新增 [`mmw-tools-broker/README.md`](../mmw-tools-broker/README.md) 并登记至 `scripts/doc-map.json`。
- `loadGithubAppModule()` 与 `scripts/whoami.mjs` 统一按 `packages/core/dist/auth/github-app.js` → `lib/core/auth/github-app.js` → `lib/auth/github-app.js` 顺序加载。
- 已从 `dsh-mmw-tools/package.json` 移除 broker 测试，并在 CI 与 Release 工作流增加独立 `Test broker` 步骤。

### 决策 2A 后端已完成（2026-12-28）

- `mmw-tools-auth` 新增 `Policy.requiresConfirmation(fullId)`（单一真源读取 `contracts/tools.json`）、`confirmations` SQLite 表与安全 `login_tx.next_path` 迁移、完整确认挑战接口、独立严格 CSP 确认页（`confirmHtml` / `confirmJs`）及安全飞书登录回跳。
- `mmw-tools-broker` 新增 `computeConfirmParamsHash`、`BROKER_REQUIRE_STRONG_CONFIRM`（`false` / `merge` / `all`）、`MMW_BROKER_SHARED_SECRET`，并在 `writePrMerge`、`writePrClose`、`writePrReview` 写入前强制调用原子 `/consume` 校验。

### 决策 2A 客户端已完成（2026-12-28）

- `packages/core` 新增 `computeConfirmParamsHash`（与 `mmw-tools-broker` 严格一致的规范化 SHA-256 指纹）与 `BrokerServerConfirmPort`（复用 `feishu.credential()`、混合短同步轮询 + HTTPS 确认链接重试），并在 `MmwRuntime` 执行管线将批准后的 `confirmationId` 透传给 `pr_merge`、`pr_close`、`pr_review` 的 broker 写请求。
- `packages/mcp-runtime` 与 `adapters/codex/install.mjs` 新增 `--confirm-mode server`（亦可通过环境变量 `MMW_CONFIRM_MODE=server` 指定）。
- 新增端到端回归测试 `packages/core/tests/broker-server-confirm.test.mjs`，联调真实 `mmw-tools-auth` 与 `mmw-tools-broker`（`strongConfirmMode: "all"`）验证了：直连 broker 无强确认被 `412` 拒绝、插件 token 不能代签、人类浏览器会话批准后重试成功且确认记录单次消费防重放。
