/**
 * dsh-mmw-tools — thin DSH Cordis adapter over in-process `@mmw-devs/mmw-tools-core`.
 *
 * No internal MCP subprocess is spawned: repository and PR tools execute
 * directly in-process while preserving DSH's native settings panel,
 * `tools/pre-execute` workspace/policy/ask gates, system prompt section, and
 * skill registry integration.
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  BrokerAuth,
  DEFAULT_AUTH_SERVICE_URL,
  DEFAULT_BROKER_URL,
  DEFAULT_DENYLIST,
  FeishuAuth,
  GithubRefusedError,
  MAX_BYTES as MAX_AUDIT_BYTES,
  RepoRegistry,
  auditPath,
  checkAgentsMd,
  createAuditLogger,
  createRedactingLogger,
  currentRunId,
  engineerRun,
  fetchAgentsMd,
  installationTokenPath,
  listToolDescriptors,
  newRunId,
  prClose,
  prCreate,
  prList,
  prMerge,
  prPreview,
  prReview,
  readRepoRegistryCache,
  redactTokens,
  repoClone,
  repoEdit,
  repoInstallationTokenPath,
  repoKey,
  repoPull,
  repoRead,
  repoRegistryCachePath,
  repoSearch,
  repoStatus,
  resolveWorkspaceMode,
  writeAuthPath,
  writeRepoRegistryCache,
  type CachedRepo,
  type RepoBindingLike,
  type RepoEntry,
  type RepoToolConfig,
  type ToolDescriptor,
  type WorkspaceSnapshot,
} from "@mmw-devs/mmw-tools-core";

import { BUNDLED_SKILLS } from "./bundled-skills.js";
import {
  CORDIS_INJECT,
  PLUGIN_DISPLAY_NAME,
  PLUGIN_ID,
  SYSTEM_PROMPT_SECTION_ORDER,
  dshDataDir,
} from "./const.js";
import { PolicyGate, installToolGate } from "./gate/gate.js";
import {
  installWorkspaceGuard,
  readSessionWorkingDirectory,
  type UnavailablePolicy,
} from "./gate/workspace-guard.js";
import { API, makeRoutes } from "./routes.js";

/** Convert JSON Schema into DSH's flat ParameterSchemaSpec. */
function mcpParameters(inputSchema: unknown): Record<
  string,
  { type: string; description?: string; required?: boolean }
> {
  const schema = (inputSchema ?? {}) as {
    properties?: Record<string, { type?: unknown; description?: unknown }>;
    required?: string[];
  };
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const out: Record<string, { type: string; description?: string; required?: boolean }> = {};

  for (const [key, prop] of Object.entries(schema.properties ?? {})) {
    const rawType = typeof prop?.type === "string" ? prop.type : "object";
    const type =
      rawType === "integer"
        ? "number"
        : ["string", "number", "boolean", "array", "object"].includes(rawType)
        ? rawType
        : "object";
    out[key] = {
      type,
      ...(typeof prop?.description === "string" && prop.description.length > 0
        ? { description: prop.description.slice(0, 300) }
        : {}),
      ...(required.has(key) ? { required: true } : {}),
    };
  }
  return out;
}

/** Publish the single-source skills bundled at build time via `build-host.mjs`. */
export function registerSkills(
  ctx: unknown,
  logger: { warn: (m: string) => void }
): Array<() => void> {
  const getSkills = serviceGetter(ctx, "skills");
  const skills = safeAccess(getSkills) as
    | { registerProvider?: (create: unknown) => () => void }
    | undefined;
  if (!skills || typeof skills.registerProvider !== "function") {
    logger.warn("mmw-tools: skills registry unavailable; skill not published");
    return [];
  }

  if (BUNDLED_SKILLS.length === 0) return [];

  const providerName = "mmw-tools";
  const invocation = { modelInvocable: true, userInvocable: true };
  const definitions = BUNDLED_SKILLS.map((entry) => ({
    name: entry.name,
    description: entry.description,
    source: "plugin",
    provider: providerName,
    invocation,
    content: entry.content,
  }));
  const candidates = definitions.map((definition, index) => ({
    name: definition.name,
    description: definition.description,
    source: definition.source,
    provider: providerName,
    rank: 100 + index,
    invocation,
    locator: definition,
  }));

  try {
    const dispose = skills.registerProvider(() => ({
      name: providerName,
      async list() {
        return candidates;
      },
      async get(candidate: { locator?: unknown }) {
        return candidate.locator ?? null;
      },
    }));
    logger.warn(
      `mmw-tools: published ${definitions.length} skill(s): ${definitions
        .map((d) => d.name)
        .join(", ")}`
    );
    return typeof dispose === "function" ? [dispose] : [];
  } catch (err) {
    logger.warn(
      `mmw-tools: skill publishing failed: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return [];
  }
}

export interface NormalizedBinding {
  owner: string;
  name: string;
  baseBranch: string;
  branchPrefix: string;
  allowlistPaths: string[];
  denylistPaths: string[];
  preflight: { cmd: string; timeoutSeconds: number };
  bootstrap: { cmd: string; whenMissing: string; timeoutSeconds: number };
}

export function resolveWorkingDir(
  configWorkingDir: string | undefined,
  binding: Pick<NormalizedBinding, "owner" | "name">,
  env: Record<string, string | undefined> = process.env
): string {
  if (configWorkingDir && configWorkingDir.length > 0) return configWorkingDir;
  if (env.GHOST_WORKING_DIR && env.GHOST_WORKING_DIR.length > 0) {
    return env.GHOST_WORKING_DIR;
  }
  return path.join(dshDataDir(), "workspaces", binding.owner, binding.name);
}

export function normalizeBinding(raw: Record<string, unknown>): NormalizedBinding {
  const str = (v: unknown, fallback: string) =>
    typeof v === "string" && v.length > 0 ? v : fallback;
  const list = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

  const preflightRaw = (raw.preflight ?? {}) as Record<string, unknown>;
  const bootRaw = (raw.bootstrap ?? {}) as Record<string, unknown>;

  return {
    owner: str(raw.owner, ""),
    name: str(raw.name, ""),
    baseBranch: str(raw.baseBranch, "main"),
    branchPrefix: str(raw.branchPrefix, "content/"),
    allowlistPaths: list(raw.allowlistPaths),
    denylistPaths:
      list(raw.denylistPaths).length > 0 ? list(raw.denylistPaths) : [...DEFAULT_DENYLIST],
    preflight: {
      cmd: str(preflightRaw.cmd, "npm run validate"),
      timeoutSeconds:
        typeof preflightRaw.timeoutSeconds === "number" ? preflightRaw.timeoutSeconds : 60,
    },
    bootstrap: {
      cmd: str(bootRaw.cmd, ""),
      whenMissing: str(bootRaw.whenMissing, "node_modules"),
      timeoutSeconds:
        typeof bootRaw.timeoutSeconds === "number" ? bootRaw.timeoutSeconds : 300,
    },
  };
}

export function buildRepoEntries(
  binding: NormalizedBinding,
  workingDir: string,
  extras: unknown
): RepoEntry[] {
  const dataDir = dshDataDir();
  const entries: RepoEntry[] = [
    {
      key: repoKey(binding.owner, binding.name),
      owner: binding.owner,
      name: binding.name,
      baseBranch: binding.baseBranch,
      branchPrefix: binding.branchPrefix,
      allowlistPaths: binding.allowlistPaths,
      denylistPaths: binding.denylistPaths,
      workingDir,
      tokenFile: installationTokenPath(dataDir),
      repoUrl: `https://github.com/${binding.owner}/${binding.name}.git`,
      preflight: binding.preflight,
      bootstrap: binding.bootstrap,
    },
  ];
  if (!Array.isArray(extras)) return entries;
  for (const raw of extras) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    const extra = normalizeBinding(record);
    if (!extra.owner || !extra.name) continue;
    const key = repoKey(extra.owner, extra.name);
    if (entries.some((entry) => entry.key === key)) continue;
    const configuredDir = typeof record.workingDir === "string" ? record.workingDir.trim() : "";
    entries.push({
      key,
      owner: extra.owner,
      name: extra.name,
      baseBranch: extra.baseBranch,
      branchPrefix: extra.branchPrefix,
      allowlistPaths: extra.allowlistPaths,
      denylistPaths: extra.denylistPaths,
      workingDir:
        configuredDir.length > 0
          ? configuredDir
          : path.join(dataDir, "workspaces", extra.owner, extra.name),
      tokenFile: repoInstallationTokenPath(key, dataDir),
      repoUrl: `https://github.com/${extra.owner}/${extra.name}.git`,
      preflight: extra.preflight,
      bootstrap: extra.bootstrap,
    });
  }
  return entries;
}

export function mergeRepoCacheEntries(configured: RepoEntry[], cached: CachedRepo[]): RepoEntry[] {
  const dataDir = dshDataDir();
  const local = new Map(configured.map((entry) => [entry.key, entry]));
  return cached.map((repo) => {
    const base = local.get(repo.key);
    return {
      key: repo.key,
      owner: repo.owner,
      name: repo.name,
      baseBranch: repo.baseBranch,
      branchPrefix: repo.branchPrefix,
      allowlistPaths: [...repo.allowlistPaths],
      denylistPaths: [...repo.denylistPaths],
      workingDir:
        base?.workingDir ?? path.join(dataDir, "workspaces", repo.owner, repo.name),
      tokenFile: base?.tokenFile ?? repoInstallationTokenPath(repo.key, dataDir),
      repoUrl: base?.repoUrl ?? `https://github.com/${repo.owner}/${repo.name}.git`,
      preflight: base?.preflight ?? { cmd: "", timeoutSeconds: 300 },
      bootstrap: base?.bootstrap ?? { cmd: "", whenMissing: "", timeoutSeconds: 600 },
      ...(repo.prDefaultDraft !== undefined ? { prDefaultDraft: repo.prDefaultDraft } : {}),
    };
  });
}

export function refreshRepoRegistry(
  registry: RepoRegistry,
  tableRepos: CachedRepo[],
  defaultRepo: string | null
): RepoEntry[] {
  const entries = mergeRepoCacheEntries(registry.entries(), tableRepos);
  if (entries.length === 0) return entries;
  const nextDefault =
    defaultRepo && entries.some((entry) => entry.key === defaultRepo)
      ? defaultRepo
      : entries[0].key;
  registry.replace(entries, nextDefault);
  return entries;
}

export function createRepoAuthResolver<T>(
  registry: RepoRegistry,
  cache: Map<string, T>,
  create: (entry: RepoEntry) => T
): (key: string) => T {
  return (key: string) => {
    const existing = cache.get(key);
    if (existing) return existing;
    const entry = registry.entry(key);
    if (!entry) throw new Error(`未知仓库：${key}`);
    const created = create(entry);
    cache.set(key, created);
    return created;
  };
}

function readTokenFromFile(file: string): string | null {
  if (!file) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { accessToken?: unknown };
    return typeof raw.accessToken === "string" && raw.accessToken.length > 0
      ? raw.accessToken
      : null;
  } catch {
    return null;
  }
}

/** Build the in-process `RepoToolConfig` for a selected repository entry. */
export function repoToolConfigFor(
  entry: RepoEntry,
  brokerUrl: string,
  writeFile = writeAuthPath(dshDataDir())
): RepoToolConfig {
  return {
    repo: entry.key,
    workingDir: entry.workingDir,
    repoUrl: entry.repoUrl,
    repoOwner: entry.owner,
    repoName: entry.name,
    baseBranch: entry.baseBranch,
    branchPrefix: entry.branchPrefix,
    allowlistPaths: entry.allowlistPaths,
    denylistPaths: entry.denylistPaths,
    preflight: entry.preflight,
    bootstrap: entry.bootstrap,
    githubToken: readTokenFromFile(entry.tokenFile) ?? process.env.GHOST_TOKEN ?? null,
    brokerUrl,
    writeAuthFile: writeFile,
  };
}

async function invokeRepoTool(
  desc: ToolDescriptor,
  args: Record<string, unknown>,
  cfg: RepoToolConfig
): Promise<unknown> {
  switch (desc.fullId) {
    case "race-ops.repo_status":
      return repoStatus({}, cfg);
    case "race-ops.repo_clone":
      return repoClone({ force: args.force as boolean | undefined }, cfg);
    case "race-ops.repo_pull":
      return repoPull(
        {
          branch: args.branch as string | undefined,
          rebase: args.rebase as boolean | undefined,
        },
        cfg
      );
    case "race-ops.repo_read":
      return repoRead(
        {
          path: args.path as string,
          max_bytes: args.max_bytes as number | undefined,
        },
        cfg
      );
    case "race-ops.repo_search":
      return repoSearch(
        {
          query: args.query as string,
          glob: args.glob as string | undefined,
          max_results: args.max_results as number | undefined,
        },
        cfg
      );
    case "race-ops.repo_edit":
      return repoEdit(
        {
          branch: args.branch as string,
          edits: args.edits as Parameters<typeof repoEdit>[0]["edits"],
          commit_message: args.commit_message as string,
        },
        cfg
      );
    case "race-ops.pr_create":
      return prCreate(
        {
          head_branch: args.head_branch as string,
          title: args.title as string,
          body: args.body as string,
          draft: args.draft as boolean | undefined,
          base: args.base as string | undefined,
        },
        cfg
      );
    case "race-ops.pr_close":
      return prClose({ pr_number: args.pr_number as number }, cfg);
    case "race-ops.pr_list":
      return prList(
        {
          state: args.state as "open" | "closed" | "all" | undefined,
          base: args.base as string | undefined,
        },
        cfg
      );
    case "race-ops.pr_preview":
      return prPreview(
        {
          pr_number: args.pr_number as number,
          wait_seconds: args.wait_seconds as number | undefined,
        },
        cfg
      );
    case "race-ops.pr_review":
      return prReview(
        {
          pr_number: args.pr_number as number,
          verdict: args.verdict as "approve" | "request_changes",
          message: args.message as string | undefined,
        },
        cfg
      );
    case "race-ops.pr_merge":
      return prMerge(
        {
          pr_number: args.pr_number as number,
          merge_method: args.merge_method as "merge" | "squash" | "rebase" | undefined,
          commit_title: args.commit_title as string | undefined,
        },
        cfg
      );
    default:
      throw new Error(`[mmw_contract_mismatch] 未实现的操作 ${desc.fullId}`);
  }
}

/* ============================================================== */
/*  Agent tool schemas                                             */
/* ============================================================== */

const STATUS_OUTPUT_SCHEMA = {
  type: "object" as const,
  additionalProperties: false as const,
  properties: {
    ok: { type: "boolean" as const, required: true as const },
    message: { type: "string" as const, required: true as const },
    pluginId: { type: "string" as const },
    repoOwner: { type: "string" as const },
    repoName: { type: "string" as const },
    baseBranch: { type: "string" as const },
    auth: {
      type: "object" as const,
      additionalProperties: false as const,
      properties: {
        status: { type: "string" as const, required: true as const },
        configured: { type: "boolean" as const, required: true as const },
        mode: { type: "string" as const },
        login: { type: "string" as const },
        scope: { type: "string" as const },
        accessTokenMasked: { type: "string" as const },
        accessTokenExpiresAt: { type: "number" as const },
        tokenUpdatedAt: { type: "string" as const },
      },
      required: true as const,
    },
    workspace: {
      type: "object" as const,
      additionalProperties: false as const,
      properties: {
        mode: { type: "string" as const, required: true as const },
        root: { type: "string" as const, required: true as const },
        repo: { type: "string" as const, required: true as const },
        marker: { type: "boolean" as const, required: true as const },
        reason: { type: "string" as const, required: true as const },
      },
    },
    agentsMdDrift: {
      type: "object" as const,
      additionalProperties: false as const,
      properties: {
        ok: { type: "boolean" as const, required: true as const },
        unavailable: { type: "boolean" as const, required: true as const },
        summary: { type: "string" as const, required: true as const },
        details: {
          type: "array" as const,
          items: {
            type: "object" as const,
            additionalProperties: true as const,
            properties: {
              label: { type: "string" as const },
              passed: { type: "boolean" as const },
              observed: { type: "string" as const },
            },
          },
          required: true as const,
        },
      },
      required: true as const,
    },
  },
};

function formatExpiry(timestampMs: number): string {
  if (timestampMs <= 0) return "永不过期";
  const remaining = Math.max(0, timestampMs - Date.now());
  const minutes = Math.floor(remaining / 60000);
  if (minutes < 60) return `约 ${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `约 ${hours} 小时 ${minutes - hours * 60} 分钟`;
  const days = Math.floor(hours / 24);
  return `约 ${days} 天 ${hours - days * 24} 小时`;
}

function makeStatusTool(deps: {
  brokerUrl: string;
  repo: Record<string, unknown>;
  agentsMdDrift: ReturnType<typeof checkAgentsMd> | null;
  flow: BrokerAuth;
  workspace?: (exec: unknown) => WorkspaceSnapshot;
}) {
  return defineTool({
    name: "mmw_tools_status",
    description:
      "查看 dsh-mmw-tools 插件状态：broker 登录、token 状态、repo binding、AGENTS.md 漂移检查、当前授权阶段。不会泄露任何密钥。",
    parameters: {},
    output: {
      schema: STATUS_OUTPUT_SCHEMA,
      render(_args, value) {
        return [{ type: "text", text: String(value.message ?? "") }];
      },
    },
    async execute(_args, exec) {
      const workspace = deps.workspace?.(exec);
      const workspaceLine = workspace
        ? workspace.mode === "managed"
          ? `工作区: managed（${workspace.repo ?? "?"}）— 本工作区纳入 mmw-tools，它声明的仓库操作走插件。`
          : workspace.mode === "bootstrap"
          ? `工作区: bootstrap（${workspace.repo ?? "?"}）— ${workspace.reason}`
          : workspace.mode === "unmanaged"
          ? "工作区: unmanaged — 本工作区不归 mmw-tools 管理。"
          : workspace.mode === "mismatch"
          ? `工作区: mismatch — ${workspace.reason}。请让用户确认仓库与规则文件。`
          : `工作区: unknown — ${workspace.reason}。`
        : "工作区: 未检查";

      await deps.flow.repoAccess();
      const view = await deps.flow.view();
      const status = await deps.flow.resolvedStatus();

      const driftLine = deps.agentsMdDrift
        ? deps.agentsMdDrift.unavailable
          ? "AGENTS.md drift: 暂无法拉取（OAuth 未完成或仓库不可匿名访问）"
          : deps.agentsMdDrift.ok
          ? "AGENTS.md drift: OK"
          : "AGENTS.md drift: ⚠️ 不一致 — 详情见 dsh web 日志"
        : "AGENTS.md drift: 未检查";

      const authLines: string[] = [`Auth 状态: ${status}`];
      if (status === "authorized") {
        authLines.push("登录方式: 飞书（无需 GitHub 账号）");
        authLines.push(`登录身份: ${view.login || "(unknown)"}`);
        authLines.push(`仓库令牌剩余: ${formatExpiry(view.accessTokenExpiresAt)}`);
        authLines.push("飞书授权剩余: 见面板「飞书授权」一栏（默认 7 天）");
        authLines.push("仓库写入由 broker 按 operation 代理；客户端 token 只读");
      } else {
        authLines.push("未登录 — 请先在面板完成飞书登录");
      }

      const nextStep =
        status === "authorized"
          ? "可直接使用仓库工具；写操作会走 broker 代理。"
          : "请用户在面板完成飞书登录（agent 不参与登录）。";

      return {
        ok: true,
        message:
          `${PLUGIN_DISPLAY_NAME} 已挂载（plugin_id=${PLUGIN_ID}，in-process core）。\n` +
          `Broker: ${deps.brokerUrl}\n` +
          `Repo binding: ${String(deps.repo.owner ?? "?")}/${String(deps.repo.name ?? "?")} (${String(deps.repo.baseBranch ?? "main")})\n` +
          `Allowed paths: ${Array.isArray(deps.repo.allowlistPaths) ? deps.repo.allowlistPaths.join(", ") : "(空)"}\n` +
          `\n--- Workspace ---\n${workspaceLine}\n` +
          `\n--- Auth ---\n${authLines.join("\n")}\n` +
          `\n--- AGENTS.md ---\n${driftLine}\n` +
          `\n下一步：${nextStep}`,
        pluginId: PLUGIN_ID,
        repoOwner: String(deps.repo.owner ?? ""),
        repoName: String(deps.repo.name ?? ""),
        baseBranch: String(deps.repo.baseBranch ?? "main"),
        auth: {
          status,
          configured: view.configured,
          mode: view.mode,
          login: view.login,
          scope: view.scope,
          accessTokenMasked: view.accessTokenMasked,
          accessTokenExpiresAt: view.accessTokenExpiresAt,
          tokenUpdatedAt: view.tokenUpdatedAt,
        },
        ...(workspace
          ? {
              workspace: {
                mode: workspace.mode,
                root: workspace.root,
                repo: workspace.repo ?? "",
                marker: workspace.marker !== null,
                reason: workspace.reason,
              },
            }
          : {}),
        agentsMdDrift: deps.agentsMdDrift ?? {
          ok: false,
          unavailable: true,
          summary: "未检查",
          details: [],
        },
      };
    },
  });
}

const MMW_TOOLS_RUN_OUTPUT = {
  type: "object" as const,
  additionalProperties: false as const,
  properties: {
    branch_suggestion: { type: "string" as const, required: true as const },
    working_dir: { type: "string" as const, required: true as const },
    repo: {
      type: "object" as const,
      additionalProperties: false as const,
      properties: {
        owner: { type: "string" as const, required: true as const },
        name: { type: "string" as const, required: true as const },
        base_branch: { type: "string" as const, required: true as const },
      },
      required: true as const,
    },
    agents_md_excerpt: { type: "string" as const, required: true as const },
    readme_excerpt: { type: "string" as const, required: true as const },
    agents_md_present: { type: "boolean" as const, required: true as const },
    readme_present: { type: "boolean" as const, required: true as const },
    allowlist: {
      type: "array" as const,
      items: { type: "string" as const },
      required: true as const,
    },
    denylist: {
      type: "array" as const,
      items: { type: "string" as const },
      required: true as const,
    },
    branch_prefix: { type: "string" as const, required: true as const },
    preflight_cmd: { type: "string" as const, required: true as const },
    tool_inventory: {
      type: "array" as const,
      items: { type: "string" as const },
      required: true as const,
    },
    instructions: { type: "string" as const, required: true as const },
  },
};

function makeEngineerRunTool(deps: {
  workingDir: string;
  repo: Record<string, unknown>;
  allowlistPaths: string[];
  denylistPaths: string[];
  branchPrefix: string;
  preflightCmd: string;
  audit: ReturnType<typeof createAuditLogger>;
}) {
  return defineTool({
    name: "mmw_tools_run",
    description:
      "为 DSH agent 准备好 GitHub 仓库工程任务的工作环境：读 AGENTS.md 和 README.md、检查绑定仓库元信息、拼出 agent 必须遵守的硬约束并返回工作指南。",
    parameters: {
      user_request: {
        type: "string",
        description: "用户的自然语言诉求。1–8 KiB；不接受含 token 形字符串。",
      },
      branch_name: {
        type: "string",
        description: "可选分支名（默认 content/<date>-<slug>）。",
      },
      draft: {
        type: "boolean",
        description: "建议的 draft PR 标志（仅作为建议，最终由 agent 决定）。",
      },
    },
    output: {
      schema: MMW_TOOLS_RUN_OUTPUT,
      render(_args, value) {
        const v = value as Record<string, unknown>;
        return [
          {
            type: "text",
            text: [
              String(v.instructions ?? ""),
              "",
              "--- AGENTS.md excerpt ---",
              String(v.agents_md_excerpt ?? ""),
              "--- README.md excerpt ---",
              String(v.readme_excerpt ?? ""),
            ].join("\n"),
          },
        ];
      },
    },
    async execute(args) {
      const input = (args ?? {}) as {
        user_request?: string;
        branch_name?: string;
        draft?: boolean;
      };
      const userRequest = String(input.user_request ?? "");
      const branch = input.branch_name ?? "";
      void deps.audit.record({
        kind: "mmw_tools_run_start",
        repo: `${String(deps.repo.owner ?? "")}/${String(deps.repo.name ?? "")}`,
        branch_name: branch,
        user_request_bytes: userRequest.length,
        draft: input.draft ?? false,
      });

      try {
        const result = await engineerRun(
          {
            user_request: userRequest,
            branch_name: branch || undefined,
            draft: input.draft,
          },
          {
            workingDir: deps.workingDir,
            repo: {
              owner: String(deps.repo.owner ?? ""),
              name: String(deps.repo.name ?? ""),
              baseBranch: String(deps.repo.baseBranch ?? "main"),
            },
            allowlistPaths: deps.allowlistPaths,
            denylistPaths: deps.denylistPaths,
            branchPrefix: deps.branchPrefix,
            preflightCmd: deps.preflightCmd,
          }
        );
        void deps.audit.record({
          kind: "mmw_tools_run_created",
          branch_suggestion: result.branch_suggestion,
          agents_md_present: result.agents_md_present,
          readme_present: result.readme_present,
        });
        return result;
      } catch (err) {
        const code =
          err instanceof Error && "code" in err
            ? String((err as { code: unknown }).code)
            : "unknown";
        void deps.audit.record({
          kind: "refused",
          tool: "mmw_tools_run",
          code,
        });
        throw err;
      }
    },
  });
}

/* ============================================================== */
/*  Bundle apply                                                   */
/* ============================================================== */

interface BundleConfig {
  brokerUrl?: string;
  repoBinding?: Record<string, unknown>;
  repos?: Array<Record<string, unknown>>;
  workingDir?: string;
  feishu?: {
    enabled?: boolean;
    authServiceUrl?: string;
    gateScope?: "mmw-tools" | "session";
  };
  workspaceGuard?: {
    enabled?: boolean;
    allowPaths?: string[];
    onUnavailable?: "allow" | "deny";
  };
}

function safeAccess<T>(get: () => T | undefined): T | undefined {
  try {
    return get();
  } catch {
    return undefined;
  }
}

function serviceGetter(ctx: unknown, name: string): () => unknown {
  return () => {
    const c = ctx as { get?: (n: string) => unknown } & Record<string, unknown>;
    if (typeof c.get === "function") {
      try {
        return c.get(name);
      } catch {
        /* fall through */
      }
    }
    return c[name];
  };
}

function whenService(
  get: () => unknown,
  register: () => () => void,
  onTimeout: () => void,
  timeoutMs = 15_000,
  intervalMs = 100
): () => void {
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposer: (() => void) | undefined;
  const deadline = Date.now() + timeoutMs;

  const attempt = () => {
    if (disposed) return;
    if (safeAccess(get) !== undefined) {
      disposer = register();
      return;
    }
    if (Date.now() >= deadline) {
      onTimeout();
      return;
    }
    timer = setTimeout(attempt, intervalMs);
    (timer as { unref?: () => void }).unref?.();
  };
  attempt();

  return () => {
    disposed = true;
    if (timer) clearTimeout(timer);
    disposer?.();
  };
}

const CONTROL_PLANE_OPS = new Set([
  "mmw-tools-status.status",
  "race-ops.select_repo",
  "race-ops.mmw_tools_run",
]);

export function apply(
  ctx: {
    tools: { register: (d: unknown) => () => void };
    webServer?: {
      port: number;
      register: (route: {
        kind: "exact";
        path: string;
        handler: (req: any, res: any) => Promise<void>;
      }) => () => void;
    };
    systemPrompt?: {
      section: (s: { name: string; order: number; text: string }) => () => void;
    };
    effect: (fn: () => () => void, label: string) => () => void;
    logger?: { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void };
  },
  config?: BundleConfig
): void {
  const dataDir = dshDataDir();
  const brokerUrl = process.env.GHOST_BROKER_URL ?? config?.brokerUrl ?? DEFAULT_BROKER_URL;
  const repo = config?.repoBinding ?? {};
  const binding = normalizeBinding(repo);
  const feishuEnabled = config?.feishu?.enabled === true;
  const feishuAuthUrl =
    process.env.MMW_TOOLS_AUTH_URL ?? config?.feishu?.authServiceUrl ?? DEFAULT_AUTH_SERVICE_URL;

  const consoleLogger = {
    info: (m: string) => console.log(m),
    warn: (m: string) => console.warn(m),
    error: (m: string) => console.error(m),
  };
  const logger = safeAccess(() => ctx.logger) ?? consoleLogger;
  const log = createRedactingLogger(logger);
  const workingDir = resolveWorkingDir(config?.workingDir, binding);
  const configuredEntries = buildRepoEntries(binding, workingDir, config?.repos);
  const cacheFile = repoRegistryCachePath(dataDir);
  const repoCache = readRepoRegistryCache(cacheFile);
  const repoEntries =
    repoCache && repoCache.repos.length > 0
      ? mergeRepoCacheEntries(configuredEntries, repoCache.repos)
      : configuredEntries;
  const defaultRepoKeyFromCache =
    repoCache?.defaultRepo && repoEntries.some((entry) => entry.key === repoCache.defaultRepo)
      ? repoCache.defaultRepo
      : undefined;
  const repos = new RepoRegistry(
    repoEntries,
    defaultRepoKeyFromCache ?? repoKey(binding.owner, binding.name)
  );
  const defaultRepoKey = repos.defaultKey;

  const workspaceOf = (exec: unknown): WorkspaceSnapshot => {
    const sessionId = (exec as { agent?: { id?: string } } | undefined)?.agent?.id;
    const selected = sessionId ? repos.selectedBy(sessionId) : undefined;
    const registry = repos
      .keys()
      .map((key) => ({ key, workingDir: repos.entry(key)?.workingDir ?? "" }))
      .filter((entry) => entry.workingDir.length > 0);
    return resolveWorkspaceMode({
      cwd: readSessionWorkingDirectory(ctx, exec),
      registry,
      selected,
    });
  };

  const audit = createAuditLogger({
    file: auditPath(dataDir),
    maxBytes: MAX_AUDIT_BYTES,
    warn: (m) => log.warn(m),
  });

  const feishu = new FeishuAuth({ authServiceUrl: feishuAuthUrl, dataDir });
  const writeFile = writeAuthPath(dataDir);
  const defaultEntry = repos.entry(defaultRepoKey);
  const auth = new BrokerAuth({
    brokerUrl,
    installationTokenFile: defaultEntry?.tokenFile ?? installationTokenPath(dataDir),
    writeAuthFile: writeFile,
    repository: defaultRepoKey,
    feishu,
  });
  const authByRepo = new Map<string, BrokerAuth>([[defaultRepoKey, auth]]);
  const authFor = createRepoAuthResolver(
    repos,
    authByRepo,
    (entry) =>
      new BrokerAuth({
        brokerUrl,
        installationTokenFile: entry.tokenFile,
        writeAuthFile: writeFile,
        repository: entry.key,
        feishu,
      })
  );
  const flow = auth;
  const gate = new PolicyGate({
    auth: feishu,
    enabled: feishuEnabled,
    sessionWide: config?.feishu?.gateScope === "session",
    repos,
  });

  ctx.effect(() => {
    void flow.hydrate();
    return () => {};
  }, "mmw-tools: hydrate auth");

  const guardConfig = config?.workspaceGuard;
  const extraRoots = Array.isArray(guardConfig?.allowPaths)
    ? guardConfig.allowPaths.filter((p): p is string => typeof p === "string" && p.length > 0)
    : [];
  const workspaceRoots = [
    ...new Set([workingDir, ...repoEntries.map((entry) => entry.workingDir), ...extraRoots]),
  ];
  const unavailablePolicy: UnavailablePolicy =
    guardConfig?.onUnavailable === "allow" ? "allow" : "deny";
  ctx.effect(
    () =>
      installWorkspaceGuard(ctx, {
        roots: workspaceRoots,
        enabled: guardConfig?.enabled !== false,
        onUnavailable: unavailablePolicy,
        modeOf: (exec) => workspaceOf(exec).mode,
        logger: log,
      }),
    "mmw-tools: workspace guard"
  );

  ctx.effect(
    () =>
      installToolGate(ctx, {
        gate,
        logger: log,
        onEvent: (event) => {
          void audit.record({
            kind: event.kind,
            runId: event.runId,
            tool: event.tool,
            decision: event.decision,
            ...(event.reason === undefined ? {} : { reason: event.reason }),
          });
        },
      }),
    "mmw-tools: tool gate"
  );

  let agentsMdDrift: ReturnType<typeof checkAgentsMd> | null = null;
  ctx.effect(() => {
    const bindingLike: RepoBindingLike = {
      owner: String(repo.owner ?? ""),
      name: String(repo.name ?? ""),
      branchPrefix: String(repo.branchPrefix ?? ""),
      allowlistPaths: Array.isArray(repo.allowlistPaths)
        ? (repo.allowlistPaths as string[])
        : [],
      preflight: repo.preflight as { cmd?: string } | undefined,
    };
    void (async () => {
      try {
        const agentsMd = await fetchAgentsMd(
          bindingLike.owner,
          bindingLike.name,
          String(repo.baseBranch ?? "main"),
          null
        );
        if (agentsMd === null) {
          agentsMdDrift = {
            ok: false,
            unavailable: true,
            details: [],
            summary: `无法拉取 AGENTS.md：${bindingLike.owner}/${bindingLike.name}@${String(repo.baseBranch ?? "main")}`,
          };
          log.warn(`mmw-tools: ${agentsMdDrift.summary}`);
        } else {
          const check = checkAgentsMd(bindingLike, agentsMd);
          agentsMdDrift = check;
          if (check.ok) log.info(`mmw-tools: ${check.summary}`);
          else log.warn(`mmw-tools: ${check.summary}`);
        }
      } catch (err) {
        log.error(
          `mmw-tools: AGENTS.md drift check threw: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    })();
    return () => {};
  }, "mmw-tools: agents-md drift");

  // 1. Control-plane tools
  ctx.effect(
    () => ctx.tools.register(makeStatusTool({ brokerUrl, repo, agentsMdDrift, flow, workspace: workspaceOf })),
    "mmw-tools: status tool"
  );

  ctx.effect(() => {
    return ctx.tools.register(
      defineTool({
        name: "mcp__mmw-tools__select_repo",
        description:
          "选择本会话要操作的仓库（owner/name）。必须先选择才能调用其他业务工具；同一会话不能改选另一个仓库。",
        parameters: {
          repo: {
            type: "string",
            description: "仓库全名，例如 mmw-devs/ffxiv-race-ops",
            required: true,
          },
        } as never,
        output: {
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              ok: { type: "boolean", required: true },
              message: { type: "string", required: true },
              repo: { type: "string", required: true },
            },
          },
          render(_args, value) {
            return [{ type: "text", text: String((value as { message?: string }).message ?? "") }];
          },
        },
        async execute(args, exec) {
          const sessionId = (exec as { agent?: { id?: string } }).agent?.id;
          if (!sessionId) {
            throw new Error("[mmw_route_denied] 无法识别当前会话，不能绑定仓库");
          }
          const requested = String((args as { repo?: unknown }).repo ?? "");
          let table = null;
          if (feishuEnabled) {
            try {
              table = await feishu.repos();
            } catch (err) {
              throw new Error(
                `[mmw_policy_unavailable] 无法刷新仓库注册表：${
                  err instanceof Error ? err.message : String(err)
                }`
              );
            }
          }
          if (table) {
            if (table.repos.length === 0) {
              throw new Error("[mmw_policy_unavailable] 授权服务没有启用任何仓库，请联系管理员");
            }
            refreshRepoRegistry(repos, table.repos, table.defaultRepo);
            for (const key of [...authByRepo.keys()]) {
              if (!repos.entry(key)) authByRepo.delete(key);
            }
            const known = repos.normalize(requested);
            if (!known) {
              throw new Error(
                `[mmw_route_denied] 未知仓库 ${JSON.stringify(requested)}；可用仓库：${repos
                  .keys()
                  .join(", ")}`
              );
            }
            let grantTable;
            try {
              grantTable = await feishu.routes(true, undefined, known);
            } catch (err) {
              throw new Error(
                `[mmw_policy_unavailable] 无法读取仓库授权：${
                  err instanceof Error ? err.message : String(err)
                }`
              );
            }
            if (!grantTable.allowedOperations.includes("race-ops.select_repo")) {
              throw new Error(
                `[mmw_route_denied] 当前账号在仓库 ${known} 没有可用角色，请联系管理员授予 viewer 或更高角色`
              );
            }
            let repoPolicy;
            try {
              repoPolicy = await authFor(known).repoPolicy();
            } catch (err) {
              throw new Error(
                `[mmw_policy_unavailable] 无法读取仓库规则：${
                  err instanceof Error ? err.message : String(err)
                }`
              );
            }
            const currentEntry = repos.entry(known);
            if (!currentEntry) {
              throw new Error(`[mmw_route_denied] 仓库 ${known} 已在刷新后的注册表中移除`);
            }
            repos.update(known, {
              ...currentEntry,
              branchPrefix: repoPolicy.rules.branchPrefix,
              allowlistPaths: [...repoPolicy.rules.allowlistPaths],
              denylistPaths: [...repoPolicy.rules.denylistPaths],
              preflight: { ...repoPolicy.rules.preflight },
              bootstrap: { ...repoPolicy.rules.bootstrap },
              prDefaultDraft: repoPolicy.rules.prDefaultDraft,
            });
            writeRepoRegistryCache(
              {
                fetchedAt: Date.now(),
                policyRevision: table.policyRevision,
                defaultRepo: table.defaultRepo,
                repos: repos.entries(),
              },
              cacheFile
            );
          }
          const requestedKey = repos.normalize(requested);
          const workspace = workspaceOf(exec);
          if (workspace.mode === "unmanaged") {
            throw new Error("[mmw_route_denied] 本工作区不归 mmw-tools 管理，不能在这里选择仓库。");
          }
          if (workspace.mode === "mismatch") {
            throw new Error(
              `[mmw_route_denied] 当前工作区与 mmw-tools 的仓库配置不一致：${workspace.reason}。请让用户确认，不要自行切换通道。`
            );
          }
          if (workspace.mode === "unknown") {
            throw new Error("[mmw_route_denied] 无法确定当前会话的工作目录，不能选择仓库。");
          }
          if (
            requestedKey &&
            workspace.repo &&
            workspace.repo !== requestedKey &&
            (workspace.mode === "managed" || workspace.mode === "bootstrap")
          ) {
            throw new Error(
              `[mmw_route_denied] 当前工作区属于 ${workspace.repo}，本会话不能选择 ${requestedKey}。`
            );
          }
          const selected = repos.select(sessionId, requested);
          if (!selected.ok) {
            throw new Error(`[mmw_route_denied] ${selected.reason}`);
          }
          const entry = repos.entry(selected.key);
          let tokenNote = "";
          try {
            const token = await authFor(selected.key).ensureInstallationToken();
            tokenNote = token ? "仓库令牌已就绪。" : "尚未登录，工具调用会被拒绝。";
          } catch (err) {
            tokenNote = `仓库令牌获取失败：${err instanceof Error ? err.message : String(err)}`;
          }
          return {
            ok: true,
            repo: selected.key,
            message: `已选择仓库 ${selected.key}（工作目录 ${entry?.workingDir ?? "?"}）。${tokenNote}`,
          };
        },
      })
    );
  }, "mmw-tools: select_repo tool");

  ctx.effect(() => {
    const allowlist = Array.isArray(repo.allowlistPaths)
      ? (repo.allowlistPaths as string[])
      : [];
    const denylist = Array.isArray(repo.denylistPaths)
      ? (repo.denylistPaths as string[])
      : [];
    return ctx.tools.register(
      makeEngineerRunTool({
        workingDir,
        repo,
        allowlistPaths: allowlist,
        denylistPaths: denylist,
        branchPrefix: String(repo.branchPrefix ?? "content/"),
        preflightCmd: String(
          (repo.preflight as { cmd?: string } | undefined)?.cmd ?? "npm run validate"
        ),
        audit,
      })
    );
  }, "mmw-tools: mmw_tools_run tool");

  // 2. Repository / PR tools registered synchronously and executed in-process.
  ctx.effect(() => {
    const repoTools = listToolDescriptors().filter((d) => !CONTROL_PLANE_OPS.has(d.fullId));
    const disposers: Array<() => void> = [];
    for (const desc of repoTools) {
      const dispose = ctx.tools.register(
        defineTool({
          name: desc.publicName,
          description: desc.description,
          parameters: mcpParameters(desc.inputSchema) as never,
          output: {
            schema: {
              type: "object",
              properties: {
                content: {
                  type: "array",
                  items: { type: "object", additionalProperties: true },
                  required: true,
                },
              },
              additionalProperties: false,
            },
            render(_args, value) {
              const content = (value as { content?: Array<{ text?: string }> } | undefined)?.content;
              const text = Array.isArray(content)
                ? content.map((b) => String(b?.text ?? "")).join("\n")
                : "";
              return [{ type: "text" as const, text }];
            },
          },
          async execute(args, exec) {
            const runId = currentRunId() ?? newRunId();
            const sessionId = (exec as { agent?: { id?: string } }).agent?.id;
            const selectedKey = sessionId ? repos.selectedBy(sessionId) : undefined;
            const entry = selectedKey
              ? repos.entry(selectedKey)
              : repos.entry(repos.defaultKey);
            if (!entry) {
              throw new Error(`[mmw_route_denied] 未知仓库配置 [${runId}]`);
            }
            const cfg = repoToolConfigFor(entry, brokerUrl, writeFile);
            try {
              const result = await invokeRepoTool(
                desc,
                (args ?? {}) as Record<string, unknown>,
                cfg
              );
              return {
                content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
              };
            } catch (err) {
              if (err instanceof GithubRefusedError) {
                throw new Error(redactTokens(`[${err.code}] ${err.message} [${runId}]`));
              }
              throw new Error(
                redactTokens(
                  `internal error in ${desc.name} [${runId}]: ${
                    err instanceof Error ? err.message : String(err)
                  }`
                )
              );
            }
          },
        })
      );
      disposers.push(dispose);
    }
    log.info(`mmw-tools: registered ${repoTools.length} in-process repo/PR tool(s)`);
    return () => {
      for (const d of disposers) d();
    };
  }, "mmw-tools: repo tools");

  // 3. Loopback HTTP routes and bundled skills.
  ctx.effect(() => {
    let disposers: Array<() => void> = [];
    const dispose = whenService(
      serviceGetter(ctx, "webServer"),
      () => {
        const ws = safeAccess(serviceGetter(ctx, "webServer")) as {
          register: (route: unknown) => () => void;
        };
        disposers.push(...registerSkills(ctx, log));
        disposers.push(
          ...makeRoutes({
            flow,
            feishu,
            brokerUrl,
            binding: {
              owner: binding.owner,
              name: binding.name,
              baseBranch: binding.baseBranch,
              allowlistPaths: binding.allowlistPaths,
            },
          }).map((r) => ws.register(r))
        );
        return () => disposers.forEach((d) => d());
      },
      () =>
        log.warn(
          "mmw-tools: `webServer` never became available; the Settings panel routes were not registered"
        )
    );
    return () => {
      dispose();
      disposers.forEach((d) => d());
    };
  }, "mmw-tools: routes");

  // 4. System prompt section.
  ctx.effect(() => {
    const paths = Object.values(API).join(", ");
    return whenService(
      serviceGetter(ctx, "systemPrompt"),
      () =>
        (
          safeAccess(serviceGetter(ctx, "systemPrompt")) as {
            section: (s: unknown) => () => void;
          }
        ).section({
          name: `plugin:${PLUGIN_ID}`,
          order: SYSTEM_PROMPT_SECTION_ORDER,
          text:
            `本机已安装 ${PLUGIN_DISPLAY_NAME} 插件（GitHub 仓库工程脚手架，plugin_id=${PLUGIN_ID}）。` +
            "Agent tools: mmw_tools_status（查看状态）、mmw_tools_run（读取上下文）。" +
            "飞书登录在 Settings → MMW Tools；agent 不参与登录流程。" +
            (feishuEnabled
              ? "飞书门禁已启用：业务工具调用前必须完成飞书授权，mmw_tools_status 始终可用。"
              : "飞书门禁未启用：当前仍由 broker 的 GitHub App 身份访问仓库。") +
            "工作区规则：插件只在纳入 mmw-tools 的仓库工作区生效，它声明支持的仓库/PR 操作才走插件；" +
            "未纳入的工作区不要调用插件工具，也不要假定用户必须改用某个具体工具。" +
            "不确定当前工作区是否纳入时，先看 mmw_tools_status 的 workspace 字段。" +
            `Loopback HTTP routes: ${paths}。`,
        }),
      () =>
        log.warn(
          "mmw-tools: `systemPrompt` never became available; the agent announcement was not registered"
        )
    );
  }, "mmw-tools: section");

  // 5. Token refresh watchdogs.
  ctx.effect(() => {
    const handle = setInterval(() => {
      void (async () => {
        try {
          const refreshed = await flow.ensureFresh();
          if (refreshed) log.info("mmw-tools: access_token auto-refreshed");
        } catch (err) {
          log.error(
            `mmw-tools: refresh watchdog threw: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      })();
    }, 60_000);
    handle.unref();
    return () => clearInterval(handle);
  }, "mmw-tools: refresh watchdog");

  ctx.effect(() => {
    if (!feishuEnabled) return () => {};
    let lastWarningAt = 0;
    const check = async () => {
      try {
        if (await feishu.refreshIfNeeded()) {
          log.info("mmw-tools: 飞书授权 token 已自动续期");
        }
      } catch (err) {
        const now = Date.now();
        if (now - lastWarningAt < 6 * 60 * 60 * 1000) return;
        lastWarningAt = now;
        log.warn(
          `mmw-tools: 飞书 token 续期失败：${err instanceof Error ? err.message : String(err)}`
        );
      }
    };
    void check();
    const handle = setInterval(() => {
      void check();
    }, 6 * 60 * 60 * 1000);
    handle.unref();
    return () => clearInterval(handle);
  }, "mmw-tools: feishu token refresh");
}

export async function ensureWorkspace(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}

export const name = PLUGIN_ID;
export const inject = CORDIS_INJECT;

export { BrokerAuth, installationTokenPath, writeAuthPath, makeRoutes, API };
