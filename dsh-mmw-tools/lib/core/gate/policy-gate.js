import { FeishuAuthError } from "../auth/feishu-auth.js";
import { isMmwToolName, resolveOperation } from "../contract/catalog.js";
import { formatRefusal } from "../errors.js";
function deny(code, message) {
    return { ok: false, code, reason: formatRefusal(code, message) };
}
function authErrorCode(err) {
    if (err.code === "auth-required" || err.code === "mmw_auth_required")
        return "mmw_auth_required";
    if (err.code === "mmw_session_expired")
        return "mmw_session_expired";
    return "mmw_policy_unavailable";
}
export class PolicyGate {
    auth;
    enabled;
    wide;
    repos;
    constructor(opts) {
        this.auth = opts.auth;
        this.enabled = opts.enabled;
        this.wide = opts.sessionWide === true;
        this.repos = opts.repos;
    }
    get isEnabled() {
        return this.enabled;
    }
    get sessionWide() {
        return this.wide;
    }
    operation(nameOrId) {
        return resolveOperation(nameOrId);
    }
    requiresConfirmation(nameOrId) {
        return resolveOperation(nameOrId)?.requiresConfirmation === true;
    }
    async check(nameOrId, sessionId, opts) {
        const spec = resolveOperation(nameOrId);
        if (!spec) {
            if (!this.wide && !isMmwToolName(nameOrId))
                return { ok: true };
            return this.enabled
                ? deny("mmw_contract_mismatch", `工具 ${nameOrId} 不在 MMW Tools 契约中，已拒绝`)
                : { ok: true };
        }
        if (!this.enabled || spec.always)
            return { ok: true };
        if (spec.fullId === "race-ops.select_repo") {
            return this.repoDecision(spec, sessionId);
        }
        const repoKey = sessionId && this.repos ? this.repos.selectedBy(sessionId) : undefined;
        if (this.repos && !repoKey) {
            return deny("mmw_route_denied", '本会话尚未选择仓库；请先调用 select_repo，参数 repo 为 "owner/name"');
        }
        let routes;
        try {
            routes = await this.auth.routes(opts?.forceRefresh === true, spec.risk === "write" ? 15_000 : undefined, repoKey);
        }
        catch (err) {
            if (err instanceof FeishuAuthError) {
                return deny(authErrorCode(err), `飞书授权不可用：${err.message}`);
            }
            return deny("mmw_policy_unavailable", "飞书授权不可用，已拒绝调用");
        }
        if (repoKey && routes.repo && routes.repo.toLowerCase() !== repoKey.toLowerCase()) {
            return deny("mmw_contract_mismatch", `授权表仓库 ${routes.repo} 与会话仓库 ${repoKey} 不一致，已拒绝`);
        }
        if (routes.allowedOperations.includes(spec.fullId)) {
            return this.repoDecision(spec, sessionId);
        }
        if (routes.contractVersion < 2 && routes.allowed.includes(spec.toolId)) {
            return this.repoDecision(spec, sessionId);
        }
        const required = routes.denied.find((entry) => entry.toolId === spec.toolId)?.requiredRoles ?? [];
        return deny("mmw_route_denied", `当前账号的角色不能消费 ${spec.toolId}` +
            (required.length > 0 ? `；需要 ${required.join(" / ")} 角色` : ""));
    }
    repoDecision(spec, sessionId) {
        if (!this.enabled || !this.repos)
            return { ok: true };
        if (spec.fullId === "race-ops.select_repo")
            return { ok: true };
        if (!sessionId) {
            return deny("mmw_route_denied", "无法识别当前会话，不能确定要操作哪个仓库");
        }
        const key = this.repos.selectedBy(sessionId);
        if (!key) {
            return deny("mmw_route_denied", '本会话尚未选择仓库；请先调用 select_repo，参数 repo 为 "owner/name"');
        }
        return { ok: true };
    }
}
