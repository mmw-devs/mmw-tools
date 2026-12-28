/**
 * Platform-agnostic policy gate backed solely by the generated contract catalog.
 *
 * Unlike the historical DSH host gate, this class never hardcodes a TOOL_MAP
 * or confirmation operation names: every lookup goes through `resolveOperation`
 * derived from `contracts/tools.json`.
 */
import type { FeishuAuth, FeishuRouteTable } from "../auth/feishu-auth.js";
import { FeishuAuthError } from "../auth/feishu-auth.js";
import { isMmwToolName, resolveOperation, type ContractOperationSpec } from "../contract/catalog.js";
import { formatRefusal, type MmwErrorCode } from "../errors.js";
import type { RepoRegistry } from "./repo-registry.js";

export type GateDecision = { ok: true } | { ok: false; code: MmwErrorCode; reason: string };

export interface PolicyAuthSource {
  routes(force?: boolean, maxAgeMs?: number, repo?: string): Promise<FeishuRouteTable>;
}

function deny(code: MmwErrorCode, message: string): GateDecision {
  return { ok: false, code, reason: formatRefusal(code, message) };
}

function authErrorCode(err: FeishuAuthError): MmwErrorCode {
  if (err.code === "auth-required" || err.code === "mmw_auth_required") return "mmw_auth_required";
  if (err.code === "mmw_session_expired") return "mmw_session_expired";
  return "mmw_policy_unavailable";
}

export class PolicyGate {
  private readonly auth: PolicyAuthSource;
  private readonly enabled: boolean;
  private readonly wide: boolean;
  private readonly repos: RepoRegistry | undefined;

  constructor(opts: {
    auth: PolicyAuthSource | FeishuAuth;
    enabled: boolean;
    sessionWide?: boolean;
    repos?: RepoRegistry;
  }) {
    this.auth = opts.auth;
    this.enabled = opts.enabled;
    this.wide = opts.sessionWide === true;
    this.repos = opts.repos;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get sessionWide(): boolean {
    return this.wide;
  }

  operation(nameOrId: string): ContractOperationSpec | undefined {
    return resolveOperation(nameOrId);
  }

  requiresConfirmation(nameOrId: string): boolean {
    return resolveOperation(nameOrId)?.requiresConfirmation === true;
  }

  async check(
    nameOrId: string,
    sessionId?: string,
    opts?: { forceRefresh?: boolean }
  ): Promise<GateDecision> {
    const spec = resolveOperation(nameOrId);
    if (!spec) {
      if (!this.wide && !isMmwToolName(nameOrId)) return { ok: true };
      return this.enabled
        ? deny("mmw_contract_mismatch", `工具 ${nameOrId} 不在 MMW Tools 契约中，已拒绝`)
        : { ok: true };
    }
    if (!this.enabled || spec.always) return { ok: true };

    if (spec.fullId === "race-ops.select_repo") {
      return this.repoDecision(spec, sessionId);
    }

    const repoKey = sessionId && this.repos ? this.repos.selectedBy(sessionId) : undefined;
    if (this.repos && !repoKey) {
      return deny(
        "mmw_route_denied",
        '本会话尚未选择仓库；请先调用 select_repo，参数 repo 为 "owner/name"'
      );
    }

    let routes: FeishuRouteTable;
    try {
      routes = await this.auth.routes(
        opts?.forceRefresh === true,
        spec.risk === "write" ? 15_000 : undefined,
        repoKey
      );
    } catch (err) {
      if (err instanceof FeishuAuthError) {
        return deny(authErrorCode(err), `飞书授权不可用：${err.message}`);
      }
      return deny("mmw_policy_unavailable", "飞书授权不可用，已拒绝调用");
    }

    if (repoKey && routes.repo && routes.repo.toLowerCase() !== repoKey.toLowerCase()) {
      return deny(
        "mmw_contract_mismatch",
        `授权表仓库 ${routes.repo} 与会话仓库 ${repoKey} 不一致，已拒绝`
      );
    }

    if (routes.allowedOperations.includes(spec.fullId)) {
      return this.repoDecision(spec, sessionId);
    }
    if (routes.contractVersion < 2 && routes.allowed.includes(spec.toolId)) {
      return this.repoDecision(spec, sessionId);
    }

    const required = routes.denied.find((entry) => entry.toolId === spec.toolId)?.requiredRoles ?? [];
    return deny(
      "mmw_route_denied",
      `当前账号的角色不能消费 ${spec.toolId}` +
        (required.length > 0 ? `；需要 ${required.join(" / ")} 角色` : "")
    );
  }

  private repoDecision(spec: ContractOperationSpec, sessionId?: string): GateDecision {
    if (!this.enabled || !this.repos) return { ok: true };
    if (spec.fullId === "race-ops.select_repo") return { ok: true };
    if (!sessionId) {
      return deny("mmw_route_denied", "无法识别当前会话，不能确定要操作哪个仓库");
    }
    const key = this.repos.selectedBy(sessionId);
    if (!key) {
      return deny(
        "mmw_route_denied",
        '本会话尚未选择仓库；请先调用 select_repo，参数 repo 为 "owner/name"'
      );
    }
    return { ok: true };
  }
}
