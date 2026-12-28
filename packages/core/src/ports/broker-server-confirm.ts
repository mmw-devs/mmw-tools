/**
 * Server-side strong confirmation port (ADR-0003 Decision 2A).
 *
 * Uses the auth core's independent browser session (`mmw_session` HttpOnly
 * cookie + CSRF) so neither the agent nor any local process reading 0600
 * token files can self-approve high-risk writes.
 *
 * Hybrid flow:
 *   1. Check whether a pending confirmation already exists for the exact
 *      `(sessionId, repo, operationId, paramsHash)` tuple and poll it.
 *   2. Otherwise create one via `POST /v1/confirmations` and optionally open
 *      the HTTPS confirm URL in the user's browser.
 *   3. Poll for up to `syncWaitMs`; if still pending, return
 *      `{ status: "required", url, ticketId, reason }` so short-timeout MCP
 *      clients never fail abruptly.
 */
import { computeConfirmParamsHash } from "../util/confirm-hash.js";
import type { ConfirmationPort, ConfirmationRequest, ConfirmationResult } from "./index.js";

export interface BrokerServerConfirmPortOptions {
  authServiceUrl: string;
  /** Returns the current Feishu plugin token (e.g. `() => feishu.credential()`). */
  getToken: () => Promise<string | null>;
  /** Optional browser opener invoked once when a new challenge is created. */
  onOpenUrl?: (url: string) => Promise<boolean> | boolean;
  /** How long to synchronously poll before returning `{ status: "required" }`. */
  syncWaitMs?: number;
  pollIntervalMs?: number;
  fetchImpl?: typeof fetch;
}

interface PendingEntry {
  confirmationId: string;
  confirmUrl: string;
  expiresAt: number;
}

interface CreateResponse {
  confirmationId?: string;
  confirmUrl?: string;
  status?: string;
  expiresAt?: number;
  error?: string;
  message?: string;
}

interface PollResponse {
  status?: string;
  error?: string;
  message?: string;
}

const DEFAULT_SYNC_WAIT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function buildSummary(request: ConfirmationRequest): Record<string, unknown> {
  const args = request.arguments ?? {};
  const summary: Record<string, unknown> = {
    operation: request.operationId,
    repo: request.repo,
  };
  if (args.pr_number !== undefined) summary.pr_number = args.pr_number;
  if (args.merge_method !== undefined) summary.merge_method = args.merge_method;
  if (args.commit_title !== undefined) summary.commit_title = args.commit_title;
  if (args.verdict !== undefined) summary.verdict = args.verdict;
  if (args.message !== undefined) summary.message = args.message;
  return summary;
}

export class BrokerServerConfirmPort implements ConfirmationPort {
  private readonly authServiceUrl: string;
  private readonly getToken: () => Promise<string | null>;
  private readonly onOpenUrl: ((url: string) => Promise<boolean> | boolean) | undefined;
  private readonly syncWaitMs: number;
  private readonly pollIntervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly pending = new Map<string, PendingEntry>();

  constructor(opts: BrokerServerConfirmPortOptions) {
    this.authServiceUrl = opts.authServiceUrl.replace(/\/+$/, "");
    this.getToken = opts.getToken;
    this.onOpenUrl = opts.onOpenUrl;
    this.syncWaitMs = opts.syncWaitMs ?? DEFAULT_SYNC_WAIT_MS;
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async requestJson<T>(
    token: string,
    pathname: string,
    init: RequestInit = {}
  ): Promise<{ ok: boolean; status: number; data: T }> {
    const res = await this.fetchImpl(`${this.authServiceUrl}${pathname}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    const text = await res.text().catch(() => "");
    let data = {} as T;
    try {
      data = (text ? JSON.parse(text) : {}) as T;
    } catch {
      data = {} as T;
    }
    return { ok: res.ok, status: res.status, data };
  }

  private async pollOnce(token: string, entry: PendingEntry): Promise<ConfirmationResult | "pending" | "expired"> {
    const res = await this.requestJson<PollResponse>(
      token,
      `/v1/confirmations/${encodeURIComponent(entry.confirmationId)}`
    );
    if (res.status === 404) return "expired";
    if (!res.ok) {
      return {
        status: "required",
        reason: res.data.message ?? `无法查询服务端确认状态（HTTP ${res.status}）`,
        url: entry.confirmUrl,
        ticketId: entry.confirmationId,
      };
    }
    if (res.data.status === "approved") {
      return { status: "approved", confirmationId: entry.confirmationId };
    }
    if (res.data.status === "denied") {
      return { status: "denied", reason: "操作者已在浏览器确认页拒绝本次操作" };
    }
    if (res.data.status === "expired" || res.data.status === "consumed") {
      return "expired";
    }
    return "pending";
  }

  async confirm(
    request: ConfirmationRequest,
    signal?: AbortSignal
  ): Promise<ConfirmationResult> {
    const token = await this.getToken();
    if (!token) {
      return { status: "denied", reason: "尚未完成飞书登录，无法发起服务端强确认" };
    }

    const paramsHash = computeConfirmParamsHash(request.operationId, request.arguments);
    const cacheKey = `${request.sessionId}:${request.repo.toLowerCase()}:${request.operationId}:${paramsHash}`;
    let entry = this.pending.get(cacheKey);

    if (entry && entry.expiresAt > Date.now()) {
      const checked = await this.pollOnce(token, entry);
      if (checked !== "pending" && checked !== "expired") {
        this.pending.delete(cacheKey);
        return checked;
      }
      if (checked === "expired") {
        this.pending.delete(cacheKey);
        entry = undefined;
      }
    } else if (entry) {
      this.pending.delete(cacheKey);
      entry = undefined;
    }

    let createdFresh = false;
    if (!entry) {
      const rawPr = request.arguments.pr_number ?? request.arguments.prNumber;
      const prNumber =
        typeof rawPr === "number" && Number.isInteger(rawPr) && rawPr > 0 ? rawPr : undefined;
      const created = await this.requestJson<CreateResponse>(token, "/v1/confirmations", {
        method: "POST",
        body: JSON.stringify({
          repo: request.repo,
          operationId: request.operationId,
          ...(prNumber !== undefined ? { prNumber } : {}),
          paramsHash,
          summary: buildSummary(request),
        }),
      });
      if (!created.ok || !created.data.confirmationId || !created.data.confirmUrl) {
        return {
          status: "denied",
          reason: created.data.message ?? `无法创建服务端强确认挑战（HTTP ${created.status}）`,
        };
      }
      entry = {
        confirmationId: created.data.confirmationId,
        confirmUrl: created.data.confirmUrl,
        expiresAt: created.data.expiresAt ?? Date.now() + 5 * 60_000,
      };
      this.pending.set(cacheKey, entry);
      createdFresh = true;
    }

    if (createdFresh && this.onOpenUrl) {
      await Promise.resolve(this.onOpenUrl(entry.confirmUrl)).catch(() => false);
    }

    const deadline = Date.now() + Math.max(0, this.syncWaitMs);
    while (Date.now() < deadline && !signal?.aborted) {
      await sleep(Math.min(this.pollIntervalMs, Math.max(1, deadline - Date.now())), signal);
      if (signal?.aborted) break;
      const polled = await this.pollOnce(token, entry);
      if (polled !== "pending") {
        this.pending.delete(cacheKey);
        if (polled === "expired") {
          return {
            status: "denied",
            reason: "服务端确认已过期，请重新发起操作",
          };
        }
        return polled;
      }
    }

    return {
      status: "required",
      url: entry.confirmUrl,
      ticketId: entry.confirmationId,
      reason: `请在浏览器打开以下飞书强确认链接批准操作 ${request.operationName}，完成后重试相同调用：${entry.confirmUrl}`,
    };
  }
}
