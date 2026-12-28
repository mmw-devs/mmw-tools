/**
 * Broker HTTP client (platform-agnostic).
 */
const REQUEST_TIMEOUT_MS = 15_000;

export type BrokerErrorCode =
  | "broker-unreachable"
  | "broker-timeout"
  | "broker-bad-response"
  | "session-required"
  | "session-rejected"
  | "login-denied"
  | "repo-mismatch";

export class BrokerError extends Error {
  readonly code: BrokerErrorCode;
  readonly status?: number;
  constructor(code: BrokerErrorCode, message: string, status?: number) {
    super(message);
    this.name = "BrokerError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export interface BrokerOptions {
  brokerUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface StartedSession {
  state: string;
  pollSecret: string;
  loginUrl: string;
  expiresAt: number;
}

export interface PolicyCommand {
  cmd: string;
  timeoutSeconds: number;
}

export interface RepoPolicyRules {
  allowlistPaths: string[];
  denylistPaths: string[];
  branchPrefix: string;
  preflight: PolicyCommand;
  bootstrap: PolicyCommand & { whenMissing: string };
  prDefaultDraft: boolean;
}

export interface RepoPolicy {
  repository: string;
  path: string;
  sha: string;
  rules: RepoPolicyRules;
}

function parseCommand(value: unknown): PolicyCommand {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const timeout = Number(record.timeoutSeconds ?? 300);
  return {
    cmd: String(record.cmd ?? ""),
    timeoutSeconds: Number.isInteger(timeout) && timeout > 0 ? timeout : 300,
  };
}

export type SessionPoll =
  | { status: "pending" }
  | { status: "expired" }
  | { status: "denied"; reason: string }
  | {
      status: "authorized";
      sessionToken: string;
      login: string;
      expiresAt: number;
    };

export interface InstallationTokenResult {
  token: string;
  expiresAt: number;
  repository: string;
  permissions: Record<string, string>;
  authMode?: "feishu" | "github";
  login?: string;
}

function trimTrailingSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

export class BrokerClient {
  private readonly base: string;
  private readonly doFetch: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: BrokerOptions) {
    if (!opts.brokerUrl || !/^https?:\/\//.test(opts.brokerUrl)) {
      throw new BrokerError(
        "broker-unreachable",
        `brokerUrl must be an absolute http(s) URL, got ${JSON.stringify(opts.brokerUrl)}`
      );
    }
    this.base = trimTrailingSlash(opts.brokerUrl);
    this.doFetch = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  private async request(
    pathname: string,
    init: RequestInit & { bearer?: string }
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": "mmw-tools",
      ...((init.headers as Record<string, string>) ?? {}),
    };
    if (init.bearer) headers.Authorization = `Bearer ${init.bearer}`;

    let res: Response;
    try {
      res = await this.doFetch(`${this.base}${pathname}`, {
        ...init,
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const name = (err as Error)?.name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new BrokerError(
          "broker-timeout",
          `broker did not answer within ${this.timeoutMs / 1000}s`
        );
      }
      throw new BrokerError(
        "broker-unreachable",
        `could not reach the broker: ${(err as Error).message}`
      );
    }

    if (res.status === 401 || res.status === 403) {
      let message = "the broker rejected this credential; sign in again";
      try {
        const body = (await res.json()) as { message?: unknown };
        if (typeof body.message === "string" && body.message.length > 0) message = body.message;
      } catch {
        /* status-only */
      }
      throw new BrokerError("session-rejected", message, res.status);
    }
    if (res.status === 429) {
      throw new BrokerError("broker-bad-response", "the broker is rate limiting; retry shortly", 429);
    }
    if (!res.ok) {
      let message = `HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { message?: unknown; error?: unknown };
        if (typeof body.message === "string") message = body.message;
        else if (typeof body.error === "string") message = body.error;
      } catch {
        /* status-only */
      }
      throw new BrokerError("broker-bad-response", `broker refused the request: ${message}`, res.status);
    }

    try {
      return await res.json();
    } catch {
      throw new BrokerError("broker-bad-response", "the broker returned a non-JSON body");
    }
  }

  async startSession(): Promise<StartedSession> {
    const body = (await this.request("/session/start", { method: "POST" })) as Partial<StartedSession>;
    if (
      typeof body.state !== "string" ||
      typeof body.pollSecret !== "string" ||
      typeof body.loginUrl !== "string" ||
      typeof body.expiresAt !== "number"
    ) {
      throw new BrokerError("broker-bad-response", "the broker's /session/start reply is malformed");
    }
    return {
      state: body.state,
      pollSecret: body.pollSecret,
      loginUrl: body.loginUrl,
      expiresAt: body.expiresAt,
    };
  }

  async pollSession(state: string, pollSecret: string): Promise<SessionPoll> {
    const body = (await this.request(
      `/session/${encodeURIComponent(state)}?secret=${encodeURIComponent(pollSecret)}`,
      { method: "GET" }
    )) as Record<string, unknown>;

    switch (body.status) {
      case "pending":
      case "expired":
        return { status: body.status };
      case "denied":
        return { status: "denied", reason: typeof body.reason === "string" ? body.reason : "denied" };
      case "authorized": {
        if (typeof body.sessionToken !== "string" || typeof body.expiresAt !== "number") {
          throw new BrokerError("broker-bad-response", "the broker's authorized reply is malformed");
        }
        return {
          status: "authorized",
          sessionToken: body.sessionToken,
          login: typeof body.login === "string" ? body.login : "",
          expiresAt: body.expiresAt,
        };
      }
      default:
        throw new BrokerError(
          "broker-bad-response",
          `the broker returned an unknown session status: ${String(body.status)}`
        );
    }
  }

  async getInstallationToken(
    sessionToken: string,
    repository?: string
  ): Promise<InstallationTokenResult> {
    if (!sessionToken) {
      throw new BrokerError("session-required", "no session token; sign in first");
    }
    const body = (await this.request(this.installationTokenPath(repository), {
      method: "POST",
      bearer: sessionToken,
    })) as Record<string, unknown>;
    return this.parseInstallationToken(body);
  }

  async getInstallationTokenForFeishu(
    feishuToken: string,
    repository?: string
  ): Promise<InstallationTokenResult> {
    if (!feishuToken) {
      throw new BrokerError("session-required", "no Feishu credential; sign in first");
    }
    const body = (await this.request(this.installationTokenPath(repository), {
      method: "POST",
      headers: { "x-mmw-feishu-token": feishuToken },
    })) as Record<string, unknown>;
    return this.parseInstallationToken(body);
  }

  async getRepoPolicy(feishuToken: string, repository: string): Promise<RepoPolicy> {
    if (!feishuToken) {
      throw new BrokerError("session-required", "no Feishu credential; sign in first");
    }
    const body = (await this.request(
      `/repo-policy?repo=${encodeURIComponent(repository)}`,
      { headers: { "x-mmw-feishu-token": feishuToken } }
    )) as Record<string, unknown>;
    const rules = body.rules as Record<string, unknown> | undefined;
    if (!rules || !Array.isArray(rules.allowlistPaths) || !Array.isArray(rules.denylistPaths)) {
      throw new BrokerError("broker-bad-response", "the broker returned an invalid repository policy");
    }
    return {
      repository: String(body.repository ?? repository),
      path: String(body.path ?? ".dsh-mmw-tools.yaml"),
      sha: String(body.sha ?? ""),
      rules: {
        allowlistPaths: rules.allowlistPaths.map(String),
        denylistPaths: rules.denylistPaths.map(String),
        branchPrefix: String(rules.branchPrefix ?? ""),
        preflight: parseCommand(rules.preflight),
        bootstrap: {
          ...parseCommand(rules.bootstrap),
          whenMissing: String((rules.bootstrap as Record<string, unknown> | undefined)?.whenMissing ?? ""),
        },
        prDefaultDraft: rules.prDefaultDraft !== false,
      },
    };
  }

  private installationTokenPath(repository?: string): string {
    const repo = (repository ?? "").trim();
    return repo.length > 0
      ? `/installation-token?repo=${encodeURIComponent(repo)}`
      : "/installation-token";
  }

  private parseInstallationToken(body: Record<string, unknown>): InstallationTokenResult {
    if (typeof body.token !== "string" || typeof body.expiresAt !== "number") {
      throw new BrokerError("broker-bad-response", "the broker's installation token reply is malformed");
    }
    const permissions: Record<string, string> = {};
    if (body.permissions && typeof body.permissions === "object") {
      for (const [k, v] of Object.entries(body.permissions as Record<string, unknown>)) {
        if (typeof v === "string") permissions[k] = v;
      }
    }
    const authMode = body.authMode === "feishu" || body.authMode === "github" ? body.authMode : undefined;
    return {
      token: body.token,
      expiresAt: body.expiresAt,
      repository: typeof body.repository === "string" ? body.repository : "",
      permissions,
      ...(authMode ? { authMode } : {}),
      ...(typeof body.login === "string" ? { login: body.login } : {}),
    };
  }

  async revoke(sessionToken: string): Promise<void> {
    if (!sessionToken) return;
    await this.request("/session/revoke", { method: "POST", bearer: sessionToken });
  }
}
