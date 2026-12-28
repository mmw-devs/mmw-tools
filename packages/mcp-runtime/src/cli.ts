#!/usr/bin/env node
/**
 * `mmw-tools` CLI — Option C sign-in, diagnostics, and standalone MCP server.
 *
 * Commands:
 *   mmw-tools login   [--auth-url <url>] [--data-dir <dir>] [--no-browser]
 *   mmw-tools logout  [--auth-url <url>] [--data-dir <dir>]
 *   mmw-tools status  [--workspace <dir>] [--auth-url <url>] [--broker-url <url>] [--data-dir <dir>] [--json]
 *   mmw-tools serve   [--adapter codex|antigravity|generic] [--workspace <dir>]
 *                     [--data-dir <dir>] [--broker-url <url>] [--auth-url <url>]
 *                     [--confirm-mode auto|elicitation-only|web] [--no-browser]
 */
import { realpathSync } from "node:fs";
import { unlink } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  CORE_VERSION,
  DEFAULT_AUTH_SERVICE_URL,
  DEFAULT_BROKER_URL,
  FeishuAuth,
  installationTokenPath,
  readRepoRegistryCache,
  repoRegistryCachePath,
  resolveDataDir,
  resolveWorkspaceMode,
  writeAuthPath,
} from "@mmw-devs/mmw-tools-core";

import { openBrowser } from "./open-browser.js";
import {
  createStandaloneServer,
  type AdapterKind,
  type ConfirmMode,
} from "./runtime-factory.js";

export interface CliDeps {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
  opener?: (url: string) => Promise<boolean>;
}

const HELP_TEXT = `mmw-tools v${CORE_VERSION}

用法:
  mmw-tools login   [--auth-url <url>] [--data-dir <dir>] [--no-browser]
  mmw-tools logout  [--auth-url <url>] [--data-dir <dir>]
  mmw-tools status  [--workspace <dir>] [--auth-url <url>] [--broker-url <url>] [--data-dir <dir>] [--json]
  mmw-tools serve   [--adapter codex|antigravity|generic] [--workspace <dir>] [--data-dir <dir>]
                    [--broker-url <url>] [--auth-url <url>] [--confirm-mode auto|elicitation-only|web|server] [--no-browser]
`;

async function removeIfExists(file: string): Promise<void> {
  try {
    await unlink(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

export async function runCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  const out = deps.stdout ?? ((text: string) => process.stdout.write(`${text}\n`));
  const errOut = deps.stderr ?? ((text: string) => process.stderr.write(`${text}\n`));
  const pollIntervalMs = deps.pollIntervalMs ?? 2_000;

  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    out(HELP_TEXT.trimEnd());
    return 0;
  }
  if (argv[0] === "--version" || argv[0] === "-v") {
    out(CORE_VERSION);
    return 0;
  }

  const command = argv[0];
  const { values } = parseArgs({
    args: argv.slice(1),
    options: {
      "auth-url": { type: "string" },
      "broker-url": { type: "string" },
      "data-dir": { type: "string" },
      workspace: { type: "string" },
      adapter: { type: "string" },
      "confirm-mode": { type: "string" },
      "no-browser": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });

  if (values.help) {
    out(HELP_TEXT.trimEnd());
    return 0;
  }

  const dataDir = resolveDataDir({ dataDir: values["data-dir"] });
  const authServiceUrl =
    values["auth-url"] ?? process.env.MMW_TOOLS_AUTH_URL ?? DEFAULT_AUTH_SERVICE_URL;
  const brokerUrl =
    values["broker-url"] ?? process.env.GHOST_BROKER_URL ?? DEFAULT_BROKER_URL;

  if (command === "login") {
    const feishu = new FeishuAuth({
      authServiceUrl,
      dataDir,
      fetchImpl: deps.fetchImpl,
    });
    const started = await feishu.begin();
    out(`请在浏览器打开以下地址完成飞书登录：\n${started.loginUrl}`);
    if (!values["no-browser"]) {
      const opener = deps.opener ?? ((url: string) => openBrowser(url));
      await opener(started.loginUrl).catch(() => false);
    }
    const deadline = Math.max(started.expiresAt, Date.now() + 60_000);
    for (;;) {
      if (Date.now() > deadline) {
        errOut("登录已超时，请重新执行 `mmw-tools login`。");
        return 1;
      }
      const result = await feishu.poll();
      if (result.status === "authorized") {
        const roles = result.roles.length > 0 ? result.roles.join(", ") : "(无)";
        out(`登录成功：${result.member.name}（角色：${roles}）`);
        return 0;
      }
      if (result.status === "denied") {
        errOut(`登录被拒绝：${result.reason ?? "未知原因"}`);
        return 1;
      }
      if (result.status === "expired") {
        errOut(`登录已过期：${result.reason ?? "请重试"}`);
        return 1;
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }

  if (command === "logout") {
    const feishu = new FeishuAuth({
      authServiceUrl,
      dataDir,
      fetchImpl: deps.fetchImpl,
    });
    await feishu.logout();
    await removeIfExists(writeAuthPath(dataDir));
    await removeIfExists(installationTokenPath(dataDir));
    out("已退出飞书登录并清理本地凭据。");
    return 0;
  }

  if (command === "status") {
    const feishu = new FeishuAuth({
      authServiceUrl,
      dataDir,
      fetchImpl: deps.fetchImpl,
    });
    const view = await feishu.view();
    const cacheFile = repoRegistryCachePath(dataDir);
    const cache = readRepoRegistryCache(cacheFile);
    const workspaceDir = values.workspace ? path.resolve(values.workspace) : process.cwd();
    const workspace = resolveWorkspaceMode({
      cwd: workspaceDir,
      registry: (cache?.repos ?? []).map((repo) => ({
        key: repo.key,
        workingDir: path.join(dataDir, "workspaces", repo.owner, repo.name),
      })),
    });
    const payload = {
      version: CORE_VERSION,
      dataDir,
      authServiceUrl,
      brokerUrl,
      auth: {
        signedIn: view.signedIn,
        ...(view.member ? { member: view.member } : {}),
        roles: view.roles,
        expiresAt: view.expiresAt,
        secondsRemaining: view.secondsRemaining,
      },
      registry: {
        cachedRepos: cache?.repos.map((r) => r.key) ?? [],
        defaultRepo: cache?.defaultRepo ?? null,
      },
      workspace,
    };
    if (values.json) {
      out(JSON.stringify(payload, null, 2));
    } else {
      out(
        [
          `mmw-tools v${CORE_VERSION}`,
          `数据目录: ${dataDir}`,
          `飞书登录: ${view.signedIn ? `已登录 (${view.member?.name ?? "unknown"}, 角色: ${view.roles.join(", ") || "无"})` : "未登录"}`,
          `缓存仓库: ${payload.registry.cachedRepos.join(", ") || "(未同步)"}`,
          `工作区 (${workspaceDir}): ${workspace.mode}${workspace.repo ? ` (${workspace.repo})` : ""} — ${workspace.reason}`,
        ].join("\n")
      );
    }
    return 0;
  }

  if (command === "serve") {
    const adapterRaw = values.adapter ?? "generic";
    if (!["codex", "antigravity", "generic"].includes(adapterRaw)) {
      errOut(`不支持的 --adapter: ${adapterRaw}（可选：codex | antigravity | generic）`);
      return 1;
    }
    const confirmModeRaw = values["confirm-mode"] ?? process.env.MMW_CONFIRM_MODE ?? "auto";
    if (!["auto", "elicitation-only", "web", "server"].includes(confirmModeRaw)) {
      errOut(`不支持的 --confirm-mode: ${confirmModeRaw}（可选：auto | elicitation-only | web | server）`);
      return 1;
    }
    const handle = await createStandaloneServer({
      adapter: adapterRaw as AdapterKind,
      confirmMode: confirmModeRaw as ConfirmMode,
      workspace: values.workspace,
      fallbackCwd: process.cwd(),
      dataDir,
      brokerUrl,
      authServiceUrl,
      autoOpenBrowser: !values["no-browser"],
    });
    await handle.connectStdio();
    if (handle.web) {
      errOut(`[mmw-tools info] ready (${handle.adapter}); local auth page: ${handle.web.url}`);
    } else {
      errOut(`[mmw-tools info] ready (${handle.adapter})`);
    }
    return 0;
  }

  errOut(`未知命令: ${command}\n\n${HELP_TEXT.trimEnd()}`);
  return 1;
}

function isMainModule(): boolean {
  if (typeof process.argv[1] !== "string") return false;
  const resolved = path.resolve(process.argv[1]);
  if (import.meta.url === pathToFileURL(resolved).href) return true;
  try {
    return import.meta.url === pathToFileURL(realpathSync(resolved)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(
        `mmw-tools error: ${err instanceof Error ? err.message : String(err)}\n`
      );
      process.exitCode = 1;
    });
}
