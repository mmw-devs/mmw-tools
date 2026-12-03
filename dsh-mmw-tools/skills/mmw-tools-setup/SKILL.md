---
name: mmw-tools-setup
description: 配置或排查 Codex 中的 MMW Tools 本地 MCP 适配器、固定仓库工作区和飞书登录时使用。
---

# MMW Tools 的 Codex 设置

使用插件包中的 `codex/install.mjs` 注册标准 MCP 服务。包装层加载原插件，Codex 直接决定并调用工具；不需要另一个 DSH Agent。

## 安装

1. 确认目标仓库工作区的绝对路径。不要将插件源码目录当成它要管理的仓库。实例固定绑定一个工作区；另一个工作区使用不同的 MCP 名称。
2. 找到当前插件包中的 `codex/install.mjs` 和支持的 Node.js。安装器需要插件及 MCP 子项目的依赖；副本中缺少依赖时，在该插件包目录运行 `pnpm install --frozen-lockfile` 和 `pnpm --dir mcp-server install --frozen-lockfile`。使用已提交的 `lib/` 与 `mcp-server/dist/`；源码修改后的构建步骤见包内 `codex/README.md`。所有路径都显式传入，安装不依赖 `PLUGIN_ROOT` 环境变量展开。
3. 先运行 `node <插件包绝对路径>/codex/install.mjs --workspace <目标工作区绝对路径> --dry-run`，核对返回的工作区、Node 路径和服务入口。需要额外配置时使用绝对路径 `--config`、`--data-dir`；服务名称可用 `--name` 指定。
4. 用户要求安装时，在同一命令中去掉 `--dry-run` 执行注册。安装器通过 `codex mcp add` 保留其他 Codex 配置。支持的 Windows npm 启动器会解析为 Node.js 入口，其他 Windows 安装使用 `--codex <codex.exe绝对路径>`。
5. 新建 Codex 聊天，使新增 MCP 服务进入当前工具列表。插件技能安装与本机 MCP 注册是两个步骤，都应检查实际状态。

## 授权与使用

先调用 `mmw_tools_status`，将其中的本地登录地址交给用户在浏览器打开，完成飞书登录。登录由用户本人完成，不要求用户在聊天粘贴 token，不读取凭据文件，也不把凭据返回模型。

登录完成后再次查看状态，按工具提示调用 `select_repo`。工作区、Git remote、仓库规则文件与授权服务注册表必须一致，未选择仓库或身份不明时业务工具会拒绝。

保留原仓库 allowlist、denylist、分支要求与 preflight。权限或 preflight 拒绝时阅读原因，不通过放宽配置或更换 GitHub 凭据绕过。仓库写操作使用 broker，broker 凭据不可用时应拒绝。

合并或关闭 PR 需要用户明确要求并通过实际确认流程；客户端无法提供所需确认时保持拒绝，不用模型参数代替用户确认。内容变更的具体流程仍按相应仓库的作业技能与 AGENTS.md 执行。

## 排查

检查 `codex mcp get <服务名>` 与 `codex mcp list` 中的实际配置。修改了插件副本、Node 路径、工作区或配置路径后，重新运行安装器并新建聊天。退出登录通过本地登录页操作。

本适配器的本地页面只提供飞书登录与状态；DSH Settings 的界面不嵌入 Codex。跨工作区使用时创建单独的固定工作区实例，保留各实例的授权、缓存和审计隔离。
