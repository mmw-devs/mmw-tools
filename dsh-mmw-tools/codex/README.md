# 在 Codex 中使用 MMW Tools

Status: living

这个目录为原插件提供定向宿主兼容层。Codex 直接调用标准 MCP 工具；
[`server.mjs`](server.mjs) 加载原来的 `apply(ctx, config)`，
[`host.mjs`](host.mjs) 提供工具注册、事件、生命周期与工作区服务。
这里不启动 DSH Agent，也不调用另一个模型。

## 安装

使用包声明的 Node 版本，并先安装、构建插件及 MCP 子项目：

```sh
cd dsh-mmw-tools
pnpm install --frozen-lockfile
pnpm --dir mcp-server install --frozen-lockfile
pnpm --dir mcp-server build
pnpm build:all
```

选择已在授权服务注册的仓库 checkout，预览注册命令，再安装：

```sh
node codex/install.mjs --workspace "/absolute/path/to/registered/checkout" --dry-run
node codex/install.mjs --workspace "/absolute/path/to/registered/checkout"
```

安装器使用当前 Node 和 MCP 入口的绝对路径，通过 Codex CLI 注册服务。
保留源码目录；移动源码或 Node 后需重新注册。Windows 使用该平台的绝对
路径；WSL 使用 WSL 路径和 Linux Node，不要混用两边的可执行文件。
完整参数见 [`install.mjs`](install.mjs) 的帮助。

注册后新建 Codex 聊天。调用 `mmw_tools_status`，打开返回的本地登录页，
由操作者完成飞书登录，然后调用 `select_repo`。管理员仍须注册仓库、授予
操作权限，并在仓库 base 分支提供 `.dsh-mmw-tools.yaml`；设置步骤见
[`插件说明`](../README.md#第一次调用之前)。

本仓库的 Codex marketplace 分发作业技能及安装引导。MCP 连接由安装器
单独注册；仅启用技能插件不等于完成本地工具连接。配置不会依赖 MCP JSON
对插件目录变量的展开。

可以先只安装技能和引导，稍后再绑定业务仓库：

```sh
codex plugin marketplace add /absolute/path/to/mmw-tools
codex plugin add mmw-tools@mmw-tools-local
```

安装器还会为所选 MCP 服务设置启动等待时间，以容纳磁盘较慢时原插件的冷启动。
`--dry-run` 会列出这项策略及对应的 Codex 配置文件；实际更新只改变该服务的
启动等待项，并保留其他配置及注释。具体值由安装器定义。

## 配置与会话

默认配置读取现有 [`cordis.patch.yml`](../cordis.patch.yml) 的插件配置；
`--config` 可以提供明确的配置文件。读取规则见 [`config.mjs`](config.mjs)。
兼容层始终启用飞书门禁与工作区检查，并将工作目录绑定到显式的
`--workspace`。配置不能借此关闭门禁或把检查失败改成放行。

一个适配进程服务一个固定工作区，进程内生成会话身份。模型提供的参数和
请求 metadata 不能覆盖该身份或工作区。`select_repo` 继续采用原插件的
一次绑定规则；跨工作区使用需要分别注册实例，跨仓库选择需要新实例。

Codex 状态目录由 `--data-dir` 或 `MMW_TOOLS_DATA_DIR` 指定；默认位置按
工作区隔离。原 DSH 安装仍使用原来的默认目录。
[`data-dir.ts`](../src/util/data-dir.ts) 定义公共目录规则；现有测试覆盖的
显式环境变量覆盖仍可用于普通 DSH 安装。Codex 入口会把凭据、注册表缓存
和审计路径指向自己的目录，不自动导入 DSH 的登录状态。

## 调用边界

兼容层保留完整 MCP 输入 schema，并在调用前校验参数。原插件注册的门禁
按工作区、飞书策略的顺序执行；仓库身份仍由注册表、Git origin 与规则标记
共同判断。授权服务不可用、没有仓库绑定或目录不匹配时拒绝调用。

合并、关闭操作需要支持 form elicitation 的 MCP 客户端向操作者确认。
取消、拒绝、无确认能力或确认后检查失败时不执行业务工具。确认通过后重新
执行门禁；它不授予角色，也不替代 broker 的归属、PR head 与契约检查。

Codex 入口设置 `MMW_REQUIRE_BROKER_WRITES=1`。MCP 子进程在实际写调用时
检查此模式：缺少 broker 或凭据时拒绝，不能回退到本机 git/gh。普通独立
MCP 使用保留原有模式。路径 allowlist/denylist、分支前缀、preflight 和
broker 服务端校验继续由原实现负责。

正常 broker 合并路径直接使用服务端的契约与 PR-head 检查，不依赖本地 `gh`
登录；只有普通独立 MCP 的 legacy 模式保留本地契约读取。

登录服务只监听本机随机端口，复用原来的飞书路由，并增加同源与 CSRF 检查。
登录结果只保存在私有文件中；MCP 状态不会返回原始凭据。stdio 的 stdout
只传输 MCP，运行日志写 stderr。客户端关闭输入或输出管道时，适配器及子进程
会关闭连接并清理资源。

## 验证与范围

```sh
pnpm test:codex
pnpm check
pnpm --dir mcp-server test
```

兼容层套件使用本地授权与 broker 夹具验证真实 stdio 调用；不使用生产
凭据或向 GitHub 写入。源码、包内容和原 DSH 回归也需要通过。
Windows、macOS 和 Linux 的验证由仓库现有 CI 矩阵运行同一套命令。
生产飞书登录和真实 GitHub PR 往返需要操作者另行完成，不能由夹具结果代替。

该兼容层只实现本插件实际使用的 DSH API 子集。原 DSH Settings 插槽不是
Codex 内嵌界面；操作者使用上述本地登录页。其他 DSH 插件、完整 DSH UI
或 DSH 模型/Agent API 不属于这个适配器的支持范围。
