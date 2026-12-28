/**
 * Standalone server assembly factory for Codex, Antigravity, and generic MCP
 * clients.
 *
 * Security invariants enforced regardless of adapter config:
 *   - Feishu authorization gate is always enabled (`feishuEnabled: true`).
 *   - Workspace guard is always enabled (`workspaceGuardEnabled: true`).
 *   - Broker write proxy is always required (`requireBrokerWrites: true`).
 */
import path from "node:path";
import { homedir } from "node:os";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  BrokerAuth,
  BrokerServerConfirmPort,
  CORE_VERSION,
  DEFAULT_AUTH_SERVICE_URL,
  DEFAULT_BROKER_URL,
  FeishuAuth,
  MAX_BYTES as MAX_AUDIT_BYTES,
  MmwRuntime,
  RepoRegistry,
  auditPath,
  createAuditLogger,
  createRedactingLogger,
  readRepoRegistryCache,
  repoInstallationTokenPath,
  repoRegistryCachePath,
  resolveDataDir,
  writeAuthPath,
  type ConfirmationPort,
  type LoggerPort,
  type RepoEntry,
} from "@mmw-devs/mmw-tools-core";

import { LoopbackWebService } from "./loopback-web.js";
import { createMmwMcpServer, type MmwMcpServerHandle } from "./mcp-server.js";
import { openBrowser } from "./open-browser.js";
import { CliAndWebAuthUiPort } from "./ports/auth-ui-port.js";
import { McpElicitationConfirmPort } from "./ports/elicitation-confirm.js";
import { LoopbackWebConfirmPort } from "./ports/loopback-confirm.js";
import { McpWorkspacePort } from "./ports/workspace-port.js";

export type AdapterKind = "codex" | "antigravity" | "generic";
export type ConfirmMode = "auto" | "elicitation-only" | "web" | "server";

export interface StandaloneServerOptions {
  adapter?: AdapterKind;
  confirmMode?: ConfirmMode;
  workspace?: string;
  fallbackCwd?: string;
  dataDir?: string;
  brokerUrl?: string;
  authServiceUrl?: string;
  enableWeb?: boolean;
  autoOpenBrowser?: boolean;
  syncWaitMs?: number;
  ticketTtlMs?: number;
  logger?: LoggerPort;
  fetchImpl?: typeof fetch;
}

export interface StandaloneServerHandle {
  adapter: AdapterKind;
  dataDir: string;
  runtime: MmwRuntime;
  mcp: MmwMcpServerHandle;
  web: LoopbackWebService | null;
  feishu: FeishuAuth;
  connectStdio(): Promise<void>;
  close(): Promise<void>;
}

const FEISHU_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;

function stderrLogger(): LoggerPort {
  const write = (level: string, message: string) => {
    process.stderr.write(`[mmw-tools ${level}] ${message}\n`);
  };
  return createRedactingLogger({
    info: (m) => write("info", m),
    warn: (m) => write("warn", m),
    error: (m) => write("error", m),
  });
}

function loadCachedRegistry(dataDir: string): RepoRegistry {
  const cacheFile = repoRegistryCachePath(dataDir);
  const cached = readRepoRegistryCache(cacheFile);
  if (!cached || cached.repos.length === 0) {
    return new RepoRegistry([], "");
  }
  const entries: RepoEntry[] = cached.repos.map((repo) => ({
    key: repo.key,
    owner: repo.owner,
    name: repo.name,
    baseBranch: repo.baseBranch,
    branchPrefix: repo.branchPrefix,
    allowlistPaths: [...repo.allowlistPaths],
    denylistPaths: [...repo.denylistPaths],
    workingDir: path.join(homedir(), ".mmw-tools", "workspaces", repo.owner, repo.name),
    tokenFile: repoInstallationTokenPath(repo.key, dataDir),
    repoUrl: `https://github.com/${repo.owner}/${repo.name}.git`,
    preflight: repo.preflight ?? { cmd: "", timeoutSeconds: 300 },
    bootstrap: repo.bootstrap ?? { cmd: "", whenMissing: "", timeoutSeconds: 600 },
    ...(repo.prDefaultDraft !== undefined ? { prDefaultDraft: repo.prDefaultDraft } : {}),
  }));
  const defaultKey =
    cached.defaultRepo && entries.some((e) => e.key === cached.defaultRepo)
      ? cached.defaultRepo
      : entries[0].key;
  return new RepoRegistry(entries, defaultKey);
}

export async function createStandaloneServer(
  opts: StandaloneServerOptions = {}
): Promise<StandaloneServerHandle> {
  const adapter: AdapterKind = opts.adapter ?? "generic";
  const confirmMode: ConfirmMode = opts.confirmMode ?? "auto";
  const dataDir = resolveDataDir({ dataDir: opts.dataDir });
  const brokerUrl =
    opts.brokerUrl ?? process.env.GHOST_BROKER_URL ?? DEFAULT_BROKER_URL;
  const authServiceUrl =
    opts.authServiceUrl ?? process.env.MMW_TOOLS_AUTH_URL ?? DEFAULT_AUTH_SERVICE_URL;
  const logger = opts.logger ? createRedactingLogger(opts.logger) : stderrLogger();

  const feishu = new FeishuAuth({
    authServiceUrl,
    dataDir,
    fetchImpl: opts.fetchImpl,
  });
  const repos = loadCachedRegistry(dataDir);
  const writeFile = writeAuthPath(dataDir);
  const cacheFile = repoRegistryCachePath(dataDir);
  const audit = createAuditLogger({
    file: auditPath(dataDir),
    maxBytes: MAX_AUDIT_BYTES,
    warn: (m) => logger.warn(m),
  });

  const authByRepo = new Map<string, BrokerAuth>();
  const authFor = (repoKey: string): BrokerAuth => {
    const existing = authByRepo.get(repoKey);
    if (existing) return existing;
    const entry = repos.entry(repoKey);
    const created = new BrokerAuth({
      brokerUrl,
      installationTokenFile: entry?.tokenFile ?? repoInstallationTokenPath(repoKey || "default", dataDir),
      writeAuthFile: writeFile,
      repository: entry?.key ?? repoKey,
      feishu,
    });
    if (repoKey) authByRepo.set(repoKey, created);
    return created;
  };

  const web =
    opts.enableWeb === false
      ? null
      : await LoopbackWebService.start({
          feishu,
          workspaceLabel: opts.workspace ?? opts.fallbackCwd ?? "(动态 MCP roots)",
          logger,
          ticketTtlMs: opts.ticketTtlMs,
          onSignInChange: async () => {
            authByRepo.clear();
          },
        });

  let serverRef: Server | undefined;
  const webConfirm = web
    ? new LoopbackWebConfirmPort({
        web,
        autoOpenBrowser: opts.autoOpenBrowser,
        syncWaitMs: opts.syncWaitMs,
      })
    : undefined;

  let confirmation: ConfirmationPort | undefined;
  if (confirmMode === "server") {
    confirmation = new BrokerServerConfirmPort({
      authServiceUrl,
      getToken: () => feishu.credential(),
      onOpenUrl: opts.autoOpenBrowser === false ? undefined : (url) => openBrowser(url),
      syncWaitMs: opts.syncWaitMs,
      fetchImpl: opts.fetchImpl,
    });
  } else if (confirmMode === "elicitation-only") {
    confirmation = new McpElicitationConfirmPort({
      getServer: () => serverRef,
    });
  } else if (confirmMode === "web" || adapter === "antigravity" || adapter === "generic") {
    confirmation = webConfirm;
  } else {
    // Codex default ("auto"): prefer MCP form elicitation, fall back to browser page.
    confirmation = new McpElicitationConfirmPort({
      getServer: () => serverRef,
      fallback: webConfirm,
    });
  }

  const workspacePort = new McpWorkspacePort({
    fixedWorkspace: opts.workspace,
    fallbackCwd: opts.fallbackCwd,
  });

  const authUi = new CliAndWebAuthUiPort({
    getLoginUrl: () => web?.url,
  });

  const runtime = new MmwRuntime({
    workspace: workspacePort,
    confirmation,
    authUi,
    logger,
    audit,
    feishu,
    repos,
    authFor,
    brokerUrl,
    writeAuthFile: writeFile,
    repoCacheFile: cacheFile,
    feishuEnabled: true,
    workspaceGuardEnabled: true,
    requireBrokerWrites: true,
    onRegistryRefresh: () => {
      for (const key of [...authByRepo.keys()]) {
        if (!repos.entry(key)) authByRepo.delete(key);
      }
    },
  });

  const refreshTimer = setInterval(() => {
    void feishu.refreshIfNeeded().catch((err) => {
      logger.warn(
        `mmw-tools: feishu token refresh failed: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    });
  }, FEISHU_REFRESH_INTERVAL_MS);
  refreshTimer.unref();

  let closed = false;
  const closeResources = async () => {
    if (closed) return;
    closed = true;
    clearInterval(refreshTimer);
    await web?.close().catch(() => {});
  };

  const instructions =
    "MMW Tools MCP server — 受飞书授权与仓库规则约束的仓库与 PR 工具。\n" +
    "调用业务工具前请先通过 `mmw_tools_status` 检查登录和工作区状态，并用 `select_repo` 绑定仓库。\n" +
    "登录可通过 CLI (`mmw-tools login`)" +
    (web ? ` 或本地授权页 (${web.url})` : "") +
    " 完成。";

  const mcp = createMmwMcpServer({
    runtime,
    workspacePort,
    serverName: `mmw-tools-${adapter}`,
    serverVersion: CORE_VERSION,
    instructions,
    logger,
    onServerCreated: (server) => {
      serverRef = server;
    },
    onClose: closeResources,
  });

  return {
    adapter,
    dataDir,
    runtime,
    mcp,
    web,
    feishu,
    connectStdio: () => mcp.connectStdio(),
    close: async () => {
      await mcp.close();
      await closeResources();
    },
  };
}
