import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { authorizeUrl, exchangeCode, fetchUserInfo, FeishuError } from "./feishu.mjs";

export class AppError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
  }
}

const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const sha256b64url = (value) => createHash("sha256").update(value).digest("base64url");

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

const memberId = (tenant, openId) => sha256(`${tenant}:${openId}`);
const iso = (ms) => new Date(ms).toISOString();
const REPO_PART = /^[A-Za-z0-9_.-]{1,100}$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;
const CONFIRM_NEXT_RE = /^\/confirm\/[A-Za-z0-9_-]{16,128}$/;
const PARAMS_HASH_RE = /^[0-9a-f]{64}$/;
const REPO_KEY_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

function safeNextPath(value) {
  return typeof value === "string" && CONFIRM_NEXT_RE.test(value) ? value : undefined;
}

function sanitizeSummary(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text, "utf8") > 4 * 1024) {
    throw new AppError(400, "mmw_confirmation_invalid", "确认摘要过大");
  }
  return JSON.parse(text);
}

function repoText(value, field, { max = 200 } = {}) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw new AppError(400, "mmw_repo_invalid", `${field} 无效`);
  }
  if (/[\u0000-\u001f]/.test(value)) {
    throw new AppError(400, "mmw_repo_invalid", `${field} 含控制字符`);
  }
  return value.trim();
}

function repoPathList(value, field) {
  if (!Array.isArray(value) || value.length > 100) {
    throw new AppError(400, "mmw_repo_invalid", `${field} 必须是路径数组`);
  }
  return value.map((item) => repoText(item, field, { max: 500 }));
}

function repoFields(input) {
  if (!input || typeof input !== "object") {
    throw new AppError(400, "mmw_repo_invalid", "仓库参数无效");
  }
  const owner = repoText(input.owner, "owner", { max: 100 });
  const name = repoText(input.name, "name", { max: 100 });
  if (!REPO_PART.test(owner) || !REPO_PART.test(name)) {
    throw new AppError(400, "mmw_repo_invalid", "owner/name 只能包含字母、数字、点、下划线和短横线");
  }
  const baseBranch = repoText(input.baseBranch ?? "main", "baseBranch");
  if (!BRANCH.test(baseBranch) || baseBranch.includes("..")) {
    throw new AppError(400, "mmw_repo_invalid", "baseBranch 无效");
  }
  const branchPrefix = repoText(input.branchPrefix ?? "content/", "branchPrefix");
  if (!BRANCH.test(branchPrefix) || branchPrefix.includes("..") || !branchPrefix.endsWith("/")) {
    throw new AppError(400, "mmw_repo_invalid", "branchPrefix 必须以 / 结尾");
  }
  if (typeof (input.enabled ?? true) !== "boolean") {
    throw new AppError(400, "mmw_repo_invalid", "enabled 必须是布尔值");
  }
  return {
    key: `${owner.toLowerCase()}/${name.toLowerCase()}`,
    owner: owner.toLowerCase(),
    name: name.toLowerCase(),
    baseBranch,
    branchPrefix,
    allowlistPaths: repoPathList(input.allowlistPaths ?? [], "allowlistPaths"),
    denylistPaths: repoPathList(input.denylistPaths ?? [], "denylistPaths"),
    enabled: input.enabled ?? true,
  };
}

/**
 * Feishu identity, member/role management, plugin tokens, and the route table.
 * HTTP concerns live in server.mjs; this class is directly testable.
 */
export class Auth {
  constructor({ store, config, policy }) {
    this.store = store;
    this.config = config;
    this.policy = policy;
    /** Plaintext plugin tokens keyed by login_tx.id_hash; removed on first poll. */
    this.pendingTokens = new Map();
  }

  now() {
    return this.config.now();
  }

  policyRevision() {
    return this.store.getPolicyRevision();
  }

  /* ---------------- login ---------------- */

  startLogin({ mode = "plugin", bootstrap = false, nextPath } = {}) {
    const loginId = randomToken(24);
    const pollSecret = randomToken(32);
    const verifier = randomToken(32);
    const createdAt = this.now();
    const expiresAt = createdAt + this.config.oauthTtlSeconds * 1000;
    const tx = {
      idHash: sha256(loginId),
      pollSecretHash: sha256(pollSecret),
      verifier,
      status: "pending",
      mode,
      bootstrap,
      nextPath: safeNextPath(nextPath),
      createdAt,
      expiresAt,
    };
    this.store.putLoginTx(tx);
    return {
      loginId,
      pollSecret,
      loginUrl: `${this.config.origin}/auth/feishu/start?login=${encodeURIComponent(loginId)}`,
      expiresAt,
    };
  }

  beginBrowser(loginId) {
    const tx = this.store.getLoginTx(sha256(loginId));
    if (!tx || tx.expiresAt <= this.now() || tx.status !== "pending") {
      throw new AppError(410, "mmw_login_expired", "登录请求已过期，请重新发起");
    }
    const browserSecret = randomToken(32);
    const oauthState = randomToken(24);
    tx.browserHash = sha256(browserSecret);
    tx.oauthState = oauthState;
    this.store.putLoginTx(tx);
    return {
      browserSecret,
      authorizeUrl: authorizeUrl({
        config: this.config,
        state: oauthState,
        codeChallenge: sha256b64url(tx.verifier),
      }),
      expiresAt: tx.expiresAt,
    };
  }

  startBrowserSession({ bootstrap = false, nextPath } = {}) {
    const started = this.startLogin({ mode: "browser", bootstrap, nextPath });
    const browser = this.beginBrowser(started.loginId);
    return { ...browser, loginId: started.loginId, expiresAt: started.expiresAt };
  }

  checkBootstrapToken(raw) {
    if (!this.config.bootstrapToken || typeof raw !== "string" || raw.length === 0) return false;
    if (this.store.getConfig("bootstrapped") === "true") return false;
    return safeEqual(raw, this.config.bootstrapToken);
  }

  async completeLogin({ state, browserSecret, code }) {
    if (typeof state !== "string" || state.length === 0) {
      throw new AppError(400, "mmw_login_invalid", "缺少授权状态");
    }
    if (typeof code !== "string" || code.length === 0 || code.length > 2048) {
      throw new AppError(400, "mmw_login_invalid", "授权未完成，请重新发起");
    }

    const tx = this.store.getLoginTxByState(state);
    if (!tx || tx.expiresAt <= this.now() || tx.status !== "pending") {
      throw new AppError(400, "mmw_login_expired", "授权会话无效或已过期，请重新登录");
    }
    if (!tx.browserHash || !safeEqual(tx.browserHash, sha256(browserSecret ?? ""))) {
      throw new AppError(403, "mmw_login_invalid", "授权会话与浏览器不匹配，请重新登录");
    }

    // Burn the transaction before the network call: replay cannot race the
    // exchange. A failed exchange requires a fresh login.
    tx.status = "consumed";
    this.store.putLoginTx(tx);

    let user;
    try {
      const credentials = await exchangeCode({
        config: this.config,
        code,
        codeVerifier: tx.verifier,
      });
      user = await fetchUserInfo({ config: this.config, accessToken: credentials.accessToken });
    } catch (error) {
      tx.status = "denied";
      tx.reason = error instanceof FeishuError ? error.kind : "exchange-failed";
      this.store.putLoginTx(tx);
      this.store.appendAudit("anonymous", "login-failed", tx.idHash, { reason: tx.reason });
      throw error instanceof FeishuError
        ? new AppError(error.status, "mmw_login_denied", error.message)
        : error;
    }

    if (user.tenantKey !== this.config.tenantKey) {
      tx.status = "denied";
      tx.reason = "tenant-mismatch";
      this.store.putLoginTx(tx);
      this.store.appendAudit("anonymous", "login-denied", tx.idHash, { reason: "tenant-mismatch" });
      throw new AppError(403, "mmw_login_denied", "仅允许指定飞书组织的成员登录");
    }

    const now = this.now();
    const at = iso(now);
    const id = memberId(this.config.tenantKey, user.openId);
    let member = this.store.getMember(id);
    if (member && !member.enabled) {
      tx.status = "denied";
      tx.reason = "disabled";
      this.store.putLoginTx(tx);
      this.store.appendAudit(id, "login-denied", tx.idHash, { reason: "disabled" });
      throw new AppError(403, "mmw_login_denied", "账号已停用");
    }
    if (!member) {
      member = {
        id,
        tenant: this.config.tenantKey,
        openId: user.openId,
        name: user.name,
        roles: [],
        permissions: [],
        enabled: true,
        version: 1,
        createdAt: at,
        updatedAt: at,
        lastLoginAt: at,
      };
    } else {
      member = { ...member, name: user.name, lastLoginAt: at, updatedAt: at };
    }

    const bootstrapped = this.store.getConfig("bootstrapped") === "true";
    const shouldBootstrap =
      !bootstrapped &&
      (tx.bootstrap || (this.config.adminOpenId.length > 0 && this.config.adminOpenId === user.openId));
    if (shouldBootstrap && !member.roles.includes("admin")) {
      member.roles = [...member.roles, "admin"];
    }

    const pluginToken = tx.mode === "plugin" ? randomToken(32) : undefined;
    const pluginTokenExpiresAt = pluginToken
      ? now + this.config.pluginTokenTtlSeconds * 1000
      : undefined;
    const sessionToken = tx.mode === "browser" ? randomToken(32) : undefined;
    const csrf = tx.mode === "browser" ? randomToken(24) : undefined;
    const sessionExpiresAt = tx.mode === "browser" ? now + this.config.sessionTtlSeconds * 1000 : undefined;

    this.store.transaction(() => {
      this.store.putMember(member);
      if (shouldBootstrap) {
        this.store.setConfig("bootstrapped", "true");
        this.store.appendAudit(id, "admin-bootstrap", id, { reason: tx.bootstrap ? "bootstrap-token" : "admin-open-id" });
      }
      if (pluginToken) {
        this.store.putPluginToken({
          tokenHash: sha256(pluginToken),
          memberId: id,
          createdAt: now,
          expiresAt: pluginTokenExpiresAt,
          lastUsedAt: now,
        });
        tx.status = "authorized";
        tx.memberId = id;
        tx.tokenHash = sha256(pluginToken);
        this.store.putLoginTx(tx);
        this.store.appendAudit(id, "login-plugin", tx.idHash);
      }
      if (sessionToken) {
        this.store.putSession({
          idHash: sha256(sessionToken),
          memberId: id,
          csrf,
          createdAt: now,
          expiresAt: sessionExpiresAt,
        });
        this.store.appendAudit(id, "login-browser", id);
      }
    });

    if (pluginToken) {
      this.pendingTokens.set(tx.idHash, { token: pluginToken, expiresAt: pluginTokenExpiresAt });
      return { mode: "plugin", member };
    }
    return {
      mode: "browser",
      member,
      nextPath: safeNextPath(tx.nextPath),
      session: { token: sessionToken, csrf, expiresAt: sessionExpiresAt },
    };
  }

  pollLogin(loginId, pollSecret) {
    const tx = this.store.getLoginTx(sha256(String(loginId ?? "")));
    if (!tx || tx.expiresAt <= this.now()) {
      if (tx?.tokenHash) this.store.deletePluginToken(tx.tokenHash);
      if (tx) this.store.deleteLoginTx(tx.idHash);
      return { status: "expired" };
    }
    if (!safeEqual(tx.pollSecretHash, sha256(String(pollSecret ?? "")))) {
      throw new AppError(403, "mmw_login_invalid", "轮询凭据无效");
    }
    if (tx.status === "pending") return { status: "pending" };
    if (tx.status === "denied") {
      this.store.deleteLoginTx(tx.idHash);
      return { status: "denied", reason: tx.reason ?? "denied" };
    }
    if (tx.status === "consumed") return { status: "pending" };
    if (tx.status !== "authorized") {
      this.store.deleteLoginTx(tx.idHash);
      return { status: "expired", reason: tx.status };
    }

    const pending = this.pendingTokens.get(tx.idHash);
    if (!pending) {
      if (tx.tokenHash) this.store.deletePluginToken(tx.tokenHash);
      this.store.deleteLoginTx(tx.idHash);
      return { status: "expired", reason: "token-not-available" };
    }
    const member = this.store.getMember(tx.memberId);
    if (!member || !member.enabled) {
      this.pendingTokens.delete(tx.idHash);
      if (tx.tokenHash) this.store.deletePluginToken(tx.tokenHash);
      this.store.deleteLoginTx(tx.idHash);
      return { status: "denied", reason: "disabled" };
    }

    this.pendingTokens.delete(tx.idHash);
    this.store.deleteLoginTx(tx.idHash);
    this.store.appendAudit(member.id, "plugin-token-issued", member.id);
    return {
      status: "authorized",
      pluginToken: pending.token,
      expiresAt: pending.expiresAt,
      member: this.publicMember(member),
      roles: [...member.roles],
      isAdmin: this.policy.isAdmin(member),
      policyRevision: this.policyRevision(),
    };
  }

  /* ---------------- sessions / tokens ---------------- */

  session(raw) {
    if (typeof raw !== "string" || raw.length === 0) return undefined;
    const session = this.store.getSession(sha256(raw));
    if (!session || session.expiresAt <= this.now()) return undefined;
    const member = this.store.getMember(session.memberId);
    if (!member || !member.enabled) return undefined;
    return { session, member };
  }

  verifyPluginToken(raw) {
    if (typeof raw !== "string" || raw.length === 0) {
      throw new AppError(401, "mmw_auth_required", "请先使用飞书登录");
    }
    const token = this.store.getPluginToken(sha256(raw));
    if (!token || token.expiresAt <= this.now()) {
      throw new AppError(401, "mmw_session_expired", "登录已过期，请重新登录");
    }
    const member = this.store.getMember(token.memberId);
    if (!member || !member.enabled) {
      throw new AppError(401, "mmw_session_expired", "账号已停用，请重新登录");
    }
    this.store.touchPluginToken(token.tokenHash, this.now());
    return member;
  }

  refreshPluginToken(raw) {
    const member = this.verifyPluginToken(raw);
    const token = randomToken(32);
    const now = this.now();
    const expiresAt = now + this.config.pluginTokenTtlSeconds * 1000;
    this.store.transaction(() => {
      this.store.deletePluginToken(sha256(raw));
      this.store.putPluginToken({
        tokenHash: sha256(token),
        memberId: member.id,
        createdAt: now,
        expiresAt,
        lastUsedAt: now,
      });
      this.store.appendAudit(member.id, "plugin-token-refresh", member.id);
    });
    return { pluginToken: token, expiresAt };
  }

  logoutPluginToken(raw) {
    if (typeof raw !== "string" || raw.length === 0) return;
    const hash = sha256(raw);
    const token = this.store.getPluginToken(hash);
    if (token) {
      this.store.deletePluginToken(hash);
      this.store.appendAudit(token.memberId, "plugin-token-logout", token.memberId);
    }
  }

  logoutSession(raw) {
    if (typeof raw !== "string" || raw.length === 0) return;
    this.store.deleteSession(sha256(raw));
  }

  /* ---------------- member / admin ---------------- */

  publicMember(member) {
    return {
      id: member.id,
      name: member.name,
      roles: [...member.roles],
      isAdmin: this.policy.isAdmin(member),
      enabled: member.enabled,
      version: member.version,
    };
  }

  memberView(member) {
    const grants = {};
    for (const { repoKey, role } of this.store.grantsForMember(member.id)) {
      (grants[repoKey] ??= []).push(role);
    }
    for (const roles of Object.values(grants)) roles.sort();
    return {
      ...this.publicMember(member),
      lastLoginAt: member.lastLoginAt,
      grants,
    };
  }

  requireAdmin(member) {
    if (!this.policy.isAdmin(member)) {
      throw new AppError(403, "mmw_admin_required", "需要权限管理员权限");
    }
  }

  listMembers(actor) {
    this.requireAdmin(actor);
    return this.store.allMembers().map((member) => this.memberView(member));
  }

  listRoles(actor) {
    this.requireAdmin(actor);
    return this.policy.roleList();
  }

  /* ---------------- repo registry ---------------- */

  repoView(repo, defaultKey) {
    return {
      key: repo.key,
      owner: repo.owner,
      name: repo.name,
      baseBranch: repo.baseBranch,
      branchPrefix: repo.branchPrefix,
      allowlistPaths: [...repo.allowlistPaths],
      denylistPaths: [...repo.denylistPaths],
      enabled: repo.enabled,
      isDefault: repo.key === defaultKey,
    };
  }

  listRepos(actor) {
    this.requireAdmin(actor);
    const defaultKey = this.store.getConfig("defaultRepo");
    return {
      defaultRepo: defaultKey ?? null,
      policyRevision: this.policyRevision(),
      repos: this.store.allRepos().map((repo) => this.repoView(repo, defaultKey)),
    };
  }

  /** Enabled repositories for a logged-in plugin. No admin required. */
  agentRepos() {
    const defaultKey = this.store.getConfig("defaultRepo");
    return {
      defaultRepo: defaultKey ?? null,
      policyRevision: this.policyRevision(),
      repos: this.store
        .allRepos()
        .filter((repo) => repo.enabled)
        .map((repo) => this.repoView(repo, defaultKey)),
    };
  }

  upsertRepo(actor, input) {
    this.requireAdmin(actor);
    const fields = repoFields(input);
    const updated = this.store.transaction(() => {
      const existing = this.store.getRepo(fields.key);
      const at = iso(this.now());
      const next = {
        ...fields,
        createdAt: existing?.createdAt ?? at,
        updatedAt: at,
      };
      this.store.putRepo(next);

      const defaultKey = this.store.getConfig("defaultRepo");
      const stillEnabled = defaultKey ? this.store.getRepo(defaultKey)?.enabled === true : false;
      if (next.enabled && (!defaultKey || !stillEnabled)) {
        this.store.setConfig("defaultRepo", next.key);
      } else if (!next.enabled && defaultKey === next.key) {
        const replacement = this.store.allRepos().find((repo) => repo.enabled);
        if (replacement) this.store.setConfig("defaultRepo", replacement.key);
        else this.store.deleteConfig("defaultRepo");
      }

      const revision = this.store.incrementPolicyRevision();
      this.store.appendAudit(actor.id, "repo-upsert", next.key, {
        before: existing
          ? {
              baseBranch: existing.baseBranch,
              branchPrefix: existing.branchPrefix,
              allowlistPaths: existing.allowlistPaths,
              denylistPaths: existing.denylistPaths,
              enabled: existing.enabled,
            }
          : null,
        after: {
          baseBranch: next.baseBranch,
          branchPrefix: next.branchPrefix,
          allowlistPaths: next.allowlistPaths,
          denylistPaths: next.denylistPaths,
          enabled: next.enabled,
        },
        revision,
      });
      return next;
    });
    return this.repoView(updated, this.store.getConfig("defaultRepo"));
  }

  updateMember(actor, id, input) {
    this.requireAdmin(actor);
    if (!input || typeof input !== "object") {
      throw new AppError(400, "mmw_member_invalid", "成员参数无效");
    }
    if (!Number.isInteger(input.version)) {
      throw new AppError(400, "mmw_member_invalid", "缺少成员版本");
    }
    if (!Array.isArray(input.roles) || input.roles.some((role) => typeof role !== "string")) {
      throw new AppError(400, "mmw_member_invalid", "角色参数无效");
    }
    if (typeof input.enabled !== "boolean") {
      throw new AppError(400, "mmw_member_invalid", "启用状态无效");
    }
    const roles = [...new Set(input.roles)];
    for (const role of roles) {
      if (!this.policy.roles.has(role)) {
        throw new AppError(400, "mmw_member_invalid", `未知角色：${role}`);
      }
    }

    let grantsByRepo;
    if (input.grants !== undefined) {
      if (!Array.isArray(input.grants)) {
        throw new AppError(400, "mmw_member_invalid", "仓库授权参数无效");
      }
      grantsByRepo = new Map();
      for (const grant of input.grants) {
        if (!grant || typeof grant.repo !== "string" || !Array.isArray(grant.roles)) {
          throw new AppError(400, "mmw_member_invalid", "仓库授权参数无效");
        }
        const repo = this.store.getRepo(grant.repo.trim().toLowerCase());
        if (!repo) throw new AppError(400, "mmw_repo_invalid", `未知仓库：${grant.repo}`);
        const grantRoles = [...new Set(grant.roles)];
        for (const role of grantRoles) {
          if (!this.policy.roles.has(role)) {
            throw new AppError(400, "mmw_member_invalid", `未知角色：${role}`);
          }
        }
        grantsByRepo.set(repo.key, grantRoles);
      }
    }

    const updated = this.store.transaction(() => {
      const member = this.store.getMember(id);
      if (!member) throw new AppError(404, "mmw_member_not_found", "成员不存在");
      if (member.version !== input.version) {
        throw new AppError(409, "mmw_member_stale", "成员状态已更新，请刷新");
      }

      const wasAdmin = member.enabled && this.policy.isAdmin(member);
      const nextCandidate = { ...member, roles, enabled: input.enabled };
      const willBeAdmin = input.enabled && this.policy.isAdmin(nextCandidate);
      if (wasAdmin && !willBeAdmin) {
        const otherAdmins = this.store
          .allMembers()
          .filter((other) => other.id !== id && other.enabled && this.policy.isAdmin(other));
        if (otherAdmins.length === 0) {
          throw new AppError(409, "mmw_last_admin", "不能停用或降级最后一位管理员");
        }
      }

      const at = iso(this.now());
      const next = {
        ...member,
        roles,
        enabled: input.enabled,
        version: member.version + 1,
        updatedAt: at,
      };
      this.store.putMember(next);
      if (grantsByRepo) {
        for (const [repoKey, repoRoles] of grantsByRepo) {
          this.store.setGrantsForMember(next.id, repoKey, repoRoles, at);
        }
      }
      if (!next.enabled) {
        this.store.deleteTokensForMember(next.id);
        this.store.deleteSessionsForMember(next.id);
      }
      const revision = this.store.incrementPolicyRevision();
      this.store.appendAudit(actor.id, "member-update", next.id, {
        before: { roles: member.roles, enabled: member.enabled },
        after: {
          roles: next.roles,
          enabled: next.enabled,
          ...(grantsByRepo ? { grants: Object.fromEntries(grantsByRepo) } : {}),
        },
        revision,
      });
      return next;
    });

    return this.memberView(updated);
  }

  listAudit(actor, limit = 100) {
    this.requireAdmin(actor);
    return this.store.listAudit(limit);
  }

  me(member) {
    return {
      ...this.memberView(member),
      policyRevision: this.policyRevision(),
      catalogRevision: this.policy.catalogRevision,
    };
  }

  routes(member, repoKey) {
    if (!repoKey) {
      return this.policy.routeTable(member, this.policyRevision(), 60);
    }
    const repo = this.store.getRepo(repoKey);
    if (!repo || !repo.enabled) {
      throw new AppError(404, "mmw_repo_unknown", "仓库未注册或已停用");
    }
    const roles = this.store
      .grantsForMember(member.id)
      .filter((grant) => grant.repoKey === repo.key)
      .map((grant) => grant.role);
    return this.policy.routeTable(member, this.policyRevision(), 60, { repo: repo.key, roles });
  }

  /* ---------------- strong confirmations ---------------- */

  createConfirmation(member, input = {}) {
    const operationId = String(input.operationId ?? "").trim();
    if (!this.policy.requiresConfirmation(operationId)) {
      throw new AppError(400, "mmw_confirmation_unsupported", "该操作未配置为需要强确认");
    }
    const repo = String(input.repo ?? "").trim().toLowerCase();
    if (!REPO_KEY_RE.test(repo)) {
      throw new AppError(400, "mmw_confirmation_invalid", "repo 格式无效");
    }
    const paramsHash = String(input.paramsHash ?? "").trim();
    if (!PARAMS_HASH_RE.test(paramsHash)) {
      throw new AppError(400, "mmw_confirmation_invalid", "paramsHash 必须是 64 位小写十六进制 SHA-256");
    }
    let prNumber = null;
    if (input.prNumber !== undefined && input.prNumber !== null) {
      const n = Number(input.prNumber);
      if (!Number.isInteger(n) || n <= 0) {
        throw new AppError(400, "mmw_confirmation_invalid", "prNumber 必须是正整数");
      }
      prNumber = n;
    }
    const summary = sanitizeSummary(input.summary);

    const routeTable = this.routes(member, repo);
    if (!routeTable.allowedOperations.includes(operationId)) {
      throw new AppError(403, "mmw_route_denied", `当前账号在仓库 ${repo} 无权执行 ${operationId}`);
    }

    const confirmationId = randomToken(32);
    const now = this.now();
    const expiresAt = now + this.config.confirmationTtlSeconds * 1000;
    const row = {
      idHash: sha256(confirmationId),
      memberId: member.id,
      repo,
      operationId,
      prNumber,
      paramsHash,
      summary,
      status: "pending",
      createdAt: now,
      expiresAt,
      decidedAt: null,
      consumedAt: null,
    };
    this.store.putConfirmation(row);
    this.store.appendAudit(member.id, "confirmation-created", row.idHash, {
      repo,
      operationId,
      prNumber,
    });
    return {
      confirmationId,
      confirmUrl: `${this.config.origin}/confirm/${confirmationId}`,
      status: "pending",
      expiresAt,
    };
  }

  getConfirmationForPlugin(member, confirmationId) {
    const idHash = sha256(String(confirmationId ?? ""));
    const row = this.store.getConfirmation(idHash);
    if (!row || row.memberId !== member.id) {
      throw new AppError(404, "mmw_confirmation_not_found", "确认请求不存在");
    }
    let status = row.status;
    if (status === "pending" && row.expiresAt <= this.now()) {
      status = "expired";
      this.store.putConfirmation({ ...row, status });
    }
    return {
      status,
      repo: row.repo,
      operationId: row.operationId,
      prNumber: row.prNumber,
      expiresAt: row.expiresAt,
      decidedAt: row.decidedAt,
    };
  }

  getConfirmationForBrowser(member, confirmationId) {
    const idHash = sha256(String(confirmationId ?? ""));
    const row = this.store.getConfirmation(idHash);
    if (!row) {
      throw new AppError(404, "mmw_confirmation_not_found", "确认请求不存在或已过期");
    }
    if (row.memberId !== member.id) {
      throw new AppError(403, "mmw_confirmation_forbidden", "该确认请求属于其他成员，无法代为批准");
    }
    const expired = row.expiresAt <= this.now();
    let status = row.status;
    if (status === "pending" && expired) {
      status = "expired";
      this.store.putConfirmation({ ...row, status });
    }
    return {
      status,
      repo: row.repo,
      operationId: row.operationId,
      prNumber: row.prNumber,
      summary: row.summary,
      expiresAt: row.expiresAt,
      decidedAt: row.decidedAt,
      expired,
    };
  }

  decideConfirmation(member, confirmationId, decision) {
    if (decision !== "approve" && decision !== "deny") {
      throw new AppError(400, "mmw_confirmation_invalid", "decision 必须是 approve 或 deny");
    }
    const idHash = sha256(String(confirmationId ?? ""));
    return this.store.transaction(() => {
      const row = this.store.getConfirmation(idHash);
      if (!row) {
        throw new AppError(404, "mmw_confirmation_not_found", "确认请求不存在");
      }
      if (row.memberId !== member.id) {
        throw new AppError(403, "mmw_confirmation_forbidden", "该确认请求属于其他成员，无法代为批准");
      }
      if (row.status !== "pending") {
        throw new AppError(409, "mmw_confirmation_finalized", "该确认请求已处理");
      }
      const now = this.now();
      if (row.expiresAt <= now) {
        this.store.putConfirmation({ ...row, status: "expired" });
        throw new AppError(410, "mmw_confirmation_expired", "确认请求已过期，请重新发起");
      }
      if (decision === "approve") {
        const routeTable = this.routes(member, row.repo);
        if (!routeTable.allowedOperations.includes(row.operationId)) {
          throw new AppError(403, "mmw_route_denied", `当前账号在仓库 ${row.repo} 已无权执行 ${row.operationId}`);
        }
      }
      const status = decision === "approve" ? "approved" : "denied";
      this.store.putConfirmation({ ...row, status, decidedAt: now });
      this.store.appendAudit(member.id, `confirmation-${status}`, row.idHash, {
        repo: row.repo,
        operationId: row.operationId,
        prNumber: row.prNumber,
      });
      return { ok: true, status, decidedAt: now };
    });
  }

  consumeConfirmation(brokerSecret, confirmationId, { memberId: wantedMember, repo, operationId, paramsHash } = {}) {
    if (!this.config.brokerSharedSecret) {
      throw new AppError(503, "mmw_broker_secret_unconfigured", "auth core 未配置 MMW_BROKER_SHARED_SECRET");
    }
    if (!brokerSecret || !safeEqual(brokerSecret, this.config.brokerSharedSecret)) {
      throw new AppError(401, "mmw_broker_unauthorized", "broker 服务间密钥无效");
    }
    const idHash = sha256(String(confirmationId ?? ""));
    return this.store.transaction(() => {
      const row = this.store.getConfirmation(idHash);
      if (!row) {
        throw new AppError(404, "mmw_confirmation_not_found", "确认请求不存在");
      }
      const now = this.now();
      if (row.expiresAt <= now) {
        if (row.status === "pending" || row.status === "approved") {
          this.store.putConfirmation({ ...row, status: "expired" });
        }
        throw new AppError(409, "mmw_confirmation_expired", "确认请求已过期");
      }
      if (row.status !== "approved") {
        throw new AppError(409, "mmw_confirmation_not_approved", `确认状态为 ${row.status}，无法执行`);
      }
      const normalizedRepo = String(repo ?? "").trim().toLowerCase();
      if (
        row.memberId !== wantedMember ||
        row.repo !== normalizedRepo ||
        row.operationId !== operationId ||
        !safeEqual(row.paramsHash, String(paramsHash ?? ""))
      ) {
        throw new AppError(403, "mmw_confirmation_mismatch", "确认请求与当前操作参数不匹配");
      }
      this.store.putConfirmation({ ...row, status: "consumed", consumedAt: now });
      this.store.appendAudit(row.memberId, "confirmation-consumed", row.idHash, {
        repo: row.repo,
        operationId: row.operationId,
        prNumber: row.prNumber,
      });
      return {
        ok: true,
        memberId: row.memberId,
        repo: row.repo,
        operationId: row.operationId,
        decidedAt: row.decidedAt,
        consumedAt: now,
      };
    });
  }

  recordEvents(member, events) {
    if (!Array.isArray(events)) {
      throw new AppError(400, "mmw_events_invalid", "events 必须是数组");
    }
    const capped = events.slice(0, 50);
    for (const event of capped) {
      if (!event || typeof event !== "object" || typeof event.type !== "string") continue;
      const safe = {
        type: event.type.slice(0, 40),
        toolId: typeof event.toolId === "string" ? event.toolId.slice(0, 120) : undefined,
        reason: typeof event.reason === "string" ? event.reason.slice(0, 120) : undefined,
        policyRevision: Number.isInteger(event.policyRevision) ? event.policyRevision : undefined,
      };
      this.store.appendAudit(member.id, "agent-event", safe.toolId ?? "route", safe);
    }
    return { accepted: capped.length };
  }
}
