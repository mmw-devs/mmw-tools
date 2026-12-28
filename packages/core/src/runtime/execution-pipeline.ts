/**
 * Unified execution pipeline for mmw-tools (ADR-0002).
 *
 * Ordering is enforced in one place for every Agent platform:
 *   WorkspacePort
 *     -> PolicyGate (by toolId.operationId)
 *     -> ConfirmationPort (when contract requiresConfirmation === true)
 *     -> Post-Confirm Recheck (workspace + force-refreshed policy)
 *     -> Tool Executor
 *     -> Audit
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import type { BrokerAuth } from "../auth/broker-auth.js";
import type { FeishuAuth } from "../auth/feishu-auth.js";
import { resolveOperation, type ContractOperationSpec } from "../contract/catalog.js";
import { MmwRefusedError } from "../errors.js";
import { PolicyGate, type PolicyAuthSource } from "../gate/policy-gate.js";
import { writeRepoRegistryCache, type CachedRepo } from "../gate/repo-cache.js";
import type { RepoEntry, RepoRegistry } from "../gate/repo-registry.js";
import { resolveWorkspaceMode, type WorkspaceSnapshot } from "../gate/workspace-mode.js";
import type {
  AuthUiPort,
  ConfirmationPort,
  ConfirmationRequest,
  LoggerPort,
  WorkspacePort,
} from "../ports/index.js";
import { GithubRefusedError } from "../repo/guard.js";
import { engineerRun } from "../repo/mmw-tools-run.js";
import { prClose } from "../repo/tools/pr-close.js";
import { prCreate } from "../repo/tools/pr-create.js";
import { prList } from "../repo/tools/pr-list.js";
import { prMerge } from "../repo/tools/pr-merge.js";
import { prPreview } from "../repo/tools/pr-preview.js";
import { prReview } from "../repo/tools/pr-review.js";
import { repoClone } from "../repo/tools/repo-clone.js";
import { repoEdit } from "../repo/tools/repo-edit.js";
import { repoPull } from "../repo/tools/repo-pull.js";
import { repoRead } from "../repo/tools/repo-read.js";
import { repoSearch } from "../repo/tools/repo-search.js";
import { repoStatus } from "../repo/tools/repo-status.js";
import { listToolDescriptors, type ToolDescriptor } from "../repo/tools/schemas.js";
import type { RepoToolConfig } from "../repo/types.js";
import type { AuditLogger } from "../util/audit.js";
import { redactDeep, redactTokens } from "../util/redaction.js";
import { newRunId, runWithRunId } from "../util/run-context.js";

export interface RuntimeRepoAuthSource {
  resolvedStatus(): Promise<string>;
  view(): Promise<{
    configured: boolean;
    mode: string;
    login: string;
    scope: string;
    accessTokenMasked: string;
    accessTokenExpiresAt: number;
    tokenUpdatedAt: string;
  }>;
  repoAccess(): Promise<{ state: string; reason: string }>;
  ensureInstallationToken(force?: boolean): Promise<string | null>;
  repoPolicy(): Promise<{
    rules: {
      branchPrefix: string;
      allowlistPaths: string[];
      denylistPaths: string[];
      preflight: { cmd: string; timeoutSeconds: number };
      bootstrap: { cmd: string; whenMissing: string; timeoutSeconds: number };
      prDefaultDraft: boolean;
    };
  }>;
}

export interface RuntimeFeishuSource extends PolicyAuthSource {
  repos(): Promise<{
    defaultRepo: string | null;
    policyRevision: number;
    repos: CachedRepo[];
  }>;
}

export type ToolExecutor = (
  args: Record<string, unknown>,
  ctx: {
    runId: string;
    sessionId: string;
    spec: ContractOperationSpec;
    workspace: WorkspaceSnapshot;
    repoEntry?: RepoEntry;
    signal?: AbortSignal;
  }
) => Promise<unknown>;

export interface MmwRuntimeOptions {
  workspace: WorkspacePort;
  confirmation?: ConfirmationPort;
  authUi?: AuthUiPort;
  logger?: LoggerPort;
  audit?: AuditLogger;
  feishu: RuntimeFeishuSource | FeishuAuth;
  repos: RepoRegistry;
  authFor: (repoKey: string) => RuntimeRepoAuthSource | BrokerAuth;
  brokerUrl: string;
  writeAuthFile: string;
  repoCacheFile?: string;
  feishuEnabled?: boolean;
  workspaceGuardEnabled?: boolean;
  requireBrokerWrites?: boolean;
  /** Optional seam for unit tests or host-specific overrides by fullId. */
  executors?: Partial<Record<string, ToolExecutor>>;
  /** Optional hook invoked when refresh replaces repo entries. */
  onRegistryRefresh?: (entries: RepoEntry[]) => void;
}

export interface ToolCallInput {
  sessionId: string;
  toolName: string;
  args?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface ToolCallResult {
  runId: string;
  operationId: string;
  data: unknown;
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

function stripLeadingCode(reason: string): string {
  return reason.replace(/^\[[a-z0-9_]+\]\s*/i, "");
}

function defaultConfirmationReason(spec: ContractOperationSpec): string {
  if (spec.id === "pr_merge") {
    return "即将合并一个 PR（会写入主分支）。是否确认？这一步必须由你本人同意，agent 不能自行决定。";
  }
  if (spec.id === "pr_close") {
    return "即将关闭一个 PR（不合并）。是否确认？这一步必须由你本人同意。";
  }
  if (spec.id === "pr_review") {
    return "即将以你的飞书身份向 PR 记录审核结论。是否确认？这一步必须由你本人同意。";
  }
  return `即将执行需要人工确认的操作 ${spec.id}。是否确认？`;
}

export class MmwRuntime {
  private readonly workspace: WorkspacePort;
  private readonly confirmation: ConfirmationPort | undefined;
  private readonly authUi: AuthUiPort | undefined;
  private readonly logger: LoggerPort;
  private readonly audit: AuditLogger | undefined;
  private readonly feishu: RuntimeFeishuSource;
  private readonly repos: RepoRegistry;
  private readonly authFor: (repoKey: string) => RuntimeRepoAuthSource;
  private readonly brokerUrl: string;
  private readonly writeAuthFile: string;
  private readonly repoCacheFile: string | undefined;
  private readonly feishuEnabled: boolean;
  private readonly workspaceGuardEnabled: boolean;
  private readonly requireBrokerWrites: boolean;
  private readonly executors: Partial<Record<string, ToolExecutor>>;
  private readonly onRegistryRefresh: ((entries: RepoEntry[]) => void) | undefined;
  readonly gate: PolicyGate;

  constructor(opts: MmwRuntimeOptions) {
    this.workspace = opts.workspace;
    this.confirmation = opts.confirmation;
    this.authUi = opts.authUi;
    this.logger = opts.logger ?? { info: () => {}, warn: () => {}, error: () => {} };
    this.audit = opts.audit;
    this.feishu = opts.feishu;
    this.repos = opts.repos;
    this.authFor = opts.authFor;
    this.brokerUrl = opts.brokerUrl;
    this.writeAuthFile = opts.writeAuthFile;
    this.repoCacheFile = opts.repoCacheFile;
    this.feishuEnabled = opts.feishuEnabled !== false;
    this.workspaceGuardEnabled = opts.workspaceGuardEnabled !== false;
    this.requireBrokerWrites = opts.requireBrokerWrites === true;
    this.executors = opts.executors ?? {};
    this.onRegistryRefresh = opts.onRegistryRefresh;
    this.gate = new PolicyGate({
      auth: this.feishu,
      enabled: this.feishuEnabled,
      repos: this.repos,
    });
  }

  listTools(): ToolDescriptor[] {
    return listToolDescriptors();
  }

  workspaceSnapshot(sessionId: string): WorkspaceSnapshot {
    const selected = this.repos.selectedBy(sessionId);
    const registry = this.repos
      .keys()
      .map((key) => ({ key, workingDir: this.repos.entry(key)?.workingDir ?? "" }))
      .filter((entry) => entry.workingDir.length > 0);
    return resolveWorkspaceMode({
      cwd: this.workspace.getWorkingDirectory(sessionId),
      registry,
      selected,
    });
  }

  private async recordAudit(event: Record<string, unknown> & { kind: "gate_decision" | "confirmation_decision" | "tool_call" | "refused" }): Promise<void> {
    if (!this.audit) return;
    await this.audit.record(event);
  }

  private checkWorkspace(spec: ContractOperationSpec, snapshot: WorkspaceSnapshot): void {
    if (!this.workspaceGuardEnabled) return;
    if (spec.fullId === "mmw-tools-status.status" || spec.fullId === "race-ops.select_repo") {
      return;
    }
    if (snapshot.mode === "managed") return;
    if (snapshot.mode === "bootstrap") {
      if (spec.fullId === "race-ops.repo_clone") return;
      throw new MmwRefusedError(
        "mmw_route_denied",
        "目标仓库尚未初始化；请先选择仓库并完成 checkout。"
      );
    }
    if (snapshot.mode === "unmanaged") {
      throw new MmwRefusedError(
        "mmw_route_denied",
        "本工作区不归 mmw-tools 管理，已拒绝调用。"
      );
    }
    if (snapshot.mode === "mismatch") {
      throw new MmwRefusedError(
        "mmw_route_denied",
        `当前工作区与 mmw-tools 的仓库配置不一致：${snapshot.reason}。请让用户确认仓库与规则文件。`
      );
    }
    throw new MmwRefusedError(
      "mmw_route_denied",
      "无法确定当前会话的工作目录，已拒绝调用。"
    );
  }

  private repoConfigFor(entry: RepoEntry): RepoToolConfig {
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
      githubToken: readTokenFromFile(entry.tokenFile),
      brokerUrl: this.brokerUrl,
      writeAuthFile: this.writeAuthFile,
      requireBrokerWrites: this.requireBrokerWrites,
    };
  }

  private mergeRegistryEntries(tableRepos: CachedRepo[], defaultRepo: string | null): RepoEntry[] {
    const local = new Map(this.repos.entries().map((entry) => [entry.key, entry]));
    const entries: RepoEntry[] = tableRepos.map((repo) => {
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
          base?.workingDir ??
          path.join(homedir(), ".mmw-tools", "workspaces", repo.owner, repo.name),
        tokenFile:
          base?.tokenFile ??
          path.join(
            path.dirname(this.writeAuthFile),
            `dsh-mmw-tools-installation-${repo.key.replace(/[^a-z0-9]+/g, "-")}.json`
          ),
        repoUrl: base?.repoUrl ?? `https://github.com/${repo.owner}/${repo.name}.git`,
        preflight: base?.preflight ?? { cmd: "", timeoutSeconds: 300 },
        bootstrap: base?.bootstrap ?? { cmd: "", whenMissing: "", timeoutSeconds: 600 },
      };
    });
    if (entries.length > 0) {
      const nextDefault =
        defaultRepo && entries.some((entry) => entry.key === defaultRepo)
          ? defaultRepo
          : entries[0].key;
      this.repos.replace(entries, nextDefault);
      this.onRegistryRefresh?.(entries);
    }
    return entries;
  }

  async execute(call: ToolCallInput): Promise<ToolCallResult> {
    const spec = resolveOperation(call.toolName);
    if (!spec) {
      throw new MmwRefusedError(
        "mmw_contract_mismatch",
        `工具 ${call.toolName} 不在 MMW Tools 契约中，已拒绝`
      );
    }

    const runId = newRunId();
    const args = call.args ?? {};

    return runWithRunId(
      runId,
      async () => {
        // 1. Workspace check (always before policy round trip)
        let workspace = this.workspaceSnapshot(call.sessionId);
        try {
          this.checkWorkspace(spec, workspace);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          await this.recordAudit({
            kind: "gate_decision",
            runId,
            tool: spec.fullId,
            decision: "deny",
            stage: "workspace",
            reason,
          });
          throw err;
        }

        // 2. Policy gate check
        const decision = await this.gate.check(spec.fullId, call.sessionId);
        if (!decision.ok) {
          await this.recordAudit({
            kind: "gate_decision",
            runId,
            tool: spec.fullId,
            decision: "deny",
            stage: "policy",
            reason: decision.reason,
          });
          throw new MmwRefusedError(decision.code, stripLeadingCode(decision.reason));
        }

        // 3. Confirmation port (strict fail-closed + post-confirm recheck)
        let approvedConfirmationId: string | undefined;
        if (spec.requiresConfirmation) {
          if (!this.confirmation) {
            const err = new MmwRefusedError(
              "mmw_confirmation_required",
              `操作 ${spec.id} 需要人工确认，但当前适配层未提供确认能力，已拒绝执行`
            );
            await this.recordAudit({
              kind: "confirmation_decision",
              runId,
              tool: spec.fullId,
              decision: "deny",
              reason: err.message,
            });
            throw err;
          }

          const selectedRepo = this.repos.selectedBy(call.sessionId) ?? workspace.repo ?? "";
          const req: ConfirmationRequest = {
            runId,
            sessionId: call.sessionId,
            operationId: spec.fullId,
            operationName: spec.id,
            repo: selectedRepo,
            workspaceRoot: workspace.root,
            reason: defaultConfirmationReason(spec),
            arguments: redactDeep(args) as Record<string, unknown>,
          };

          const confirmation = await this.confirmation.confirm(req, call.signal);
          if (confirmation.status === "denied") {
            const err = new MmwRefusedError(
              "mmw_confirmation_denied",
              confirmation.reason ?? "操作者已拒绝或取消本次确认"
            );
            await this.recordAudit({
              kind: "confirmation_decision",
              runId,
              tool: spec.fullId,
              decision: "deny",
              reason: err.message,
            });
            throw err;
          }
          if (confirmation.status === "required") {
            const details: Record<string, unknown> = {};
            if (confirmation.url) details.url = confirmation.url;
            if (confirmation.ticketId) details.ticketId = confirmation.ticketId;
            const err = new MmwRefusedError(
              "mmw_confirmation_required",
              confirmation.reason,
              Object.keys(details).length > 0 ? details : undefined
            );
            await this.recordAudit({
              kind: "confirmation_decision",
              runId,
              tool: spec.fullId,
              decision: "required",
              reason: err.message,
            });
            throw err;
          }

          approvedConfirmationId = confirmation.confirmationId;
          await this.recordAudit({
            kind: "confirmation_decision",
            runId,
            tool: spec.fullId,
            decision: "approved",
          });

          // Post-confirm recheck: workspace + force-refreshed policy
          workspace = this.workspaceSnapshot(call.sessionId);
          try {
            this.checkWorkspace(spec, workspace);
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            await this.recordAudit({
              kind: "gate_decision",
              runId,
              tool: spec.fullId,
              decision: "deny",
              stage: "post_confirm_workspace",
              reason,
            });
            throw err;
          }

          const recheck = await this.gate.check(spec.fullId, call.sessionId, {
            forceRefresh: true,
          });
          if (!recheck.ok) {
            await this.recordAudit({
              kind: "gate_decision",
              runId,
              tool: spec.fullId,
              decision: "deny",
              stage: "post_confirm_policy",
              reason: recheck.reason,
            });
            throw new MmwRefusedError(recheck.code, stripLeadingCode(recheck.reason));
          }
        }

        // 4. Execute tool
        const selectedKey = this.repos.selectedBy(call.sessionId);
        const repoEntry = selectedKey
          ? this.repos.entry(selectedKey)
          : this.repos.entry(this.repos.defaultKey);

        try {
          const override = this.executors[spec.fullId];
          const data = override
            ? await override(args, {
                runId,
                sessionId: call.sessionId,
                spec,
                workspace,
                repoEntry,
                signal: call.signal,
              })
            : await this.dispatchBuiltin(
                spec,
                args,
                call.sessionId,
                workspace,
                repoEntry,
                approvedConfirmationId
              );

          await this.recordAudit({
            kind: "tool_call",
            runId,
            tool: spec.fullId,
            repo: selectedKey ?? "",
            outcome: "ok",
          });
          return { runId, operationId: spec.fullId, data };
        } catch (err) {
          if (err instanceof GithubRefusedError) {
            const message = redactTokens(err.message);
            await this.recordAudit({
              kind: "refused",
              runId,
              tool: spec.fullId,
              code: err.code,
              reason: message,
            });
            throw new MmwRefusedError(err.code, message);
          }
          if (err instanceof MmwRefusedError) {
            await this.recordAudit({
              kind: "refused",
              runId,
              tool: spec.fullId,
              code: err.code,
              reason: redactTokens(err.message),
            });
            throw err;
          }
          this.logger.error(
            `mmw-tools: ${spec.fullId} [${runId}] crashed: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
          throw err;
        }
      },
      spec.fullId
    );
  }

  private async dispatchBuiltin(
    spec: ContractOperationSpec,
    args: Record<string, unknown>,
    sessionId: string,
    workspace: WorkspaceSnapshot,
    repoEntry: RepoEntry | undefined,
    confirmationId?: string
  ): Promise<unknown> {
    if (spec.fullId === "mmw-tools-status.status") {
      const flow = this.authFor(repoEntry?.key ?? this.repos.defaultKey);
      await flow.repoAccess();
      const view = await flow.view();
      const status = await flow.resolvedStatus();
      const signIn = this.authUi?.describeSignIn();
      return {
        ok: true,
        repo: repoEntry?.key ?? "",
        selectedRepo: this.repos.selectedBy(sessionId) ?? null,
        brokerUrl: this.brokerUrl,
        workspace,
        auth: { status, ...view },
        ...(signIn ? { signIn } : {}),
      };
    }

    if (spec.fullId === "race-ops.select_repo") {
      const requested = String(args.repo ?? "");
      if (this.feishuEnabled) {
        let table;
        try {
          table = await this.feishu.repos();
        } catch (err) {
          throw new MmwRefusedError(
            "mmw_policy_unavailable",
            `无法刷新仓库注册表：${err instanceof Error ? err.message : String(err)}`
          );
        }
        if (table.repos.length === 0) {
          throw new MmwRefusedError(
            "mmw_policy_unavailable",
            "授权服务没有启用任何仓库，请联系管理员"
          );
        }
        this.mergeRegistryEntries(table.repos, table.defaultRepo);
        const known = this.repos.normalize(requested);
        if (!known) {
          throw new MmwRefusedError(
            "mmw_route_denied",
            `未知仓库 ${JSON.stringify(requested)}；可用仓库：${this.repos.keys().join(", ")}`
          );
        }
        let grantTable;
        try {
          grantTable = await this.feishu.routes(true, undefined, known);
        } catch (err) {
          throw new MmwRefusedError(
            "mmw_policy_unavailable",
            `无法读取仓库授权：${err instanceof Error ? err.message : String(err)}`
          );
        }
        if (!grantTable.allowedOperations.includes("race-ops.select_repo")) {
          throw new MmwRefusedError(
            "mmw_route_denied",
            `当前账号在仓库 ${known} 没有可用角色，请联系管理员授予 viewer 或更高角色`
          );
        }
        let repoPolicy;
        try {
          repoPolicy = await this.authFor(known).repoPolicy();
        } catch (err) {
          throw new MmwRefusedError(
            "mmw_policy_unavailable",
            `无法读取仓库规则：${err instanceof Error ? err.message : String(err)}`
          );
        }
        const currentEntry = this.repos.entry(known);
        if (!currentEntry) {
          throw new MmwRefusedError("mmw_route_denied", `仓库 ${known} 已在刷新后的注册表中移除`);
        }
        this.repos.update(known, {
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
            repos: this.repos.entries(),
          },
          this.repoCacheFile
        );
      }

      const requestedKey = this.repos.normalize(requested);
      const currentWorkspace = this.workspaceSnapshot(sessionId);
      if (currentWorkspace.mode === "unmanaged") {
        throw new MmwRefusedError("mmw_route_denied", "本工作区不归 mmw-tools 管理，不能在这里选择仓库。");
      }
      if (currentWorkspace.mode === "mismatch") {
        throw new MmwRefusedError(
          "mmw_route_denied",
          `当前工作区与 mmw-tools 的仓库配置不一致：${currentWorkspace.reason}。`
        );
      }
      if (currentWorkspace.mode === "unknown") {
        throw new MmwRefusedError("mmw_route_denied", "无法确定当前会话的工作目录，不能选择仓库。");
      }
      if (
        requestedKey &&
        currentWorkspace.repo &&
        currentWorkspace.repo !== requestedKey &&
        (currentWorkspace.mode === "managed" || currentWorkspace.mode === "bootstrap")
      ) {
        throw new MmwRefusedError(
          "mmw_route_denied",
          `当前工作区属于 ${currentWorkspace.repo}，本会话不能选择 ${requestedKey}。`
        );
      }

      const selected = this.repos.select(sessionId, requested);
      if (!selected.ok) throw new MmwRefusedError("mmw_route_denied", selected.reason);
      const entry = this.repos.entry(selected.key);
      let tokenNote = "";
      try {
        const token = await this.authFor(selected.key).ensureInstallationToken();
        tokenNote = token ? "仓库令牌已就绪。" : "尚未登录，工具调用会被拒绝。";
      } catch (err) {
        tokenNote = `仓库令牌获取失败：${err instanceof Error ? err.message : String(err)}`;
      }
      return {
        ok: true,
        repo: selected.key,
        message: `已选择仓库 ${selected.key}（工作目录 ${entry?.workingDir ?? "?"}）。${tokenNote}`,
      };
    }

    if (!repoEntry) {
      throw new MmwRefusedError("mmw_route_denied", "未找到当前会话绑定的仓库配置");
    }

    const cfg = this.repoConfigFor(repoEntry);
    switch (spec.fullId) {
      case "race-ops.mmw_tools_run":
        return engineerRun(
          {
            user_request: String(args.user_request ?? ""),
            branch_name: args.branch_name as string | undefined,
            draft: args.draft as boolean | undefined,
          },
          {
            workingDir: cfg.workingDir,
            repo: { owner: cfg.repoOwner, name: cfg.repoName, baseBranch: cfg.baseBranch },
            allowlistPaths: cfg.allowlistPaths,
            denylistPaths: cfg.denylistPaths,
            branchPrefix: cfg.branchPrefix,
            preflightCmd: cfg.preflight.cmd,
          }
        );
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
        return prClose(
          { pr_number: args.pr_number as number },
          confirmationId ? { ...cfg, confirmationId } : cfg
        );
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
          confirmationId ? { ...cfg, confirmationId } : cfg
        );
      case "race-ops.pr_merge":
        return prMerge(
          {
            pr_number: args.pr_number as number,
            merge_method: args.merge_method as "merge" | "squash" | "rebase" | undefined,
            commit_title: args.commit_title as string | undefined,
          },
          confirmationId ? { ...cfg, confirmationId } : cfg
        );
      default:
        throw new MmwRefusedError("mmw_contract_mismatch", `未实现的操作 ${spec.fullId}`);
    }
  }
}
