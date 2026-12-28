# mmw-tools-broker

Status: living

`mmw-tools-broker/` 是跨 Agent 平台（DSH、Codex、Antigravity）共用的服务端 GitHub App token broker 与读写代理，由原 `dsh-mmw-tools/broker/` 提取为顶层独立服务（见 [`docs/ADR-0003-BROKER-SEPARATION-AND-STRONG-CONFIRM.md`](../docs/ADR-0003-BROKER-SEPARATION-AND-STRONG-CONFIRM.md)）。

## 职责与边界

- 持有 GitHub App 私钥，仅向客户端签发短期**只读** installation token。
- 写操作（`/v1/write/*`）每次逐请求校验飞书路由表或 GitHub 组织白名单，写 token 绝不离开 broker 内存。
- 读代理（`/v1/read/*`）维护仓库 bare mirror 并按需签发 bundle 与 PR/check 视图。
- 运行时规则读取（`GET /repo-policy?repo=`）以仓库 base 分支的 `.dsh-mmw-tools.yaml` 为准。
- 仅监听 `127.0.0.1`，公网 TLS 由 nginx 终止。

`github-app.js` 辅助模块按以下顺序加载，同时兼容 monorepo 源码与线上部署：

1. `../packages/core/dist/auth/github-app.js`
2. `../lib/core/auth/github-app.js`
3. `../lib/auth/github-app.js`（线上历史 `/opt/race-ops-broker` 布局兼容）

## 关键环境变量

完整配置解析以 [`server.mjs`](server.mjs) 的 `loadConfig()` 为准。常用控制项：

| 变量 | 作用 |
|---|---|
| `MMW_TOOLS_AUTH_URL` | `mmw-tools-auth` origin（飞书身份、路由表与强确认校验） |
| `MMW_BROKER_SHARED_SECRET` | 与 `mmw-tools-auth` 共享的服务间密钥（强确认 `/consume`） |
| `BROKER_REQUIRE_STRONG_CONFIRM` | 服务端强确认开关：`false`（默认）、`merge`（仅 `pr_merge`）、`all` / `true`（全部受控写操作） |
| `BROKER_WRITE_ENABLED` | 启用 `/v1/write/*` 写代理（设为 `"true"`） |
| `BROKER_READ_ENABLED` | 启用 `/v1/read/*` 读代理（设为 `"true"`） |
| `BROKER_READ_CACHE_DIR` | bare mirror 缓存目录 |
| `BROKER_REPOS` | 额外允许仓库 JSON 数组 |
| `BROKER_OWNERSHIP_FILE` | `pr_close` 分支归属账本路径 |
| `BROKER_AUDIT_LOG` | 追加写 JSONL 审计日志路径 |

## 测试

先构建 `packages/core`，再从仓库根运行：

```sh
node dsh-mmw-tools/node_modules/typescript/bin/tsc -p packages/core/tsconfig.json
node mmw-tools-broker/tests/core.test.mjs
node mmw-tools-broker/tests/read-cache.test.mjs
node mmw-tools-broker/tests/server.test.mjs
```

`server.test.mjs` 需要本地 loopback HTTP，`read-cache.test.mjs` 需要 `git` 在 `PATH` 中。

## 部署

部署脚本与配置模板见 [`deploy/`](deploy/)，设计与威胁模型见 [`dsh-mmw-tools/docs/AUTH-BROKER.md`](../dsh-mmw-tools/docs/AUTH-BROKER.md)。
