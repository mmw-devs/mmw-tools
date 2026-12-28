/**
 * Hardened loopback HTTP service shared by Feishu sign-in and one-time
 * human confirmation pages.
 *
 * Security invariants (adapted from ADR-0002 & origin/codex/mmw-tools-compat):
 *   - Listens exclusively on `127.0.0.1:0` (ephemeral port).
 *   - Enforces single exact `Host` header, loopback remote address,
 *     non-cross-site `Sec-Fetch-Site`, exact `Origin` checks, constant-time
 *     CSRF token validation, strict JSON content-type & 8 KiB body limit.
 *   - Renders HTML with per-request nonce CSP and `no-store` caching.
 *   - Confirmation tickets are bound to a SHA-256 fingerprint of
 *     `(sessionId, operationId, repo, canonical(arguments))`, expire after a
 *     short TTL, and are consumed atomically on use.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { ConfirmationRequest, FeishuAuth, LoggerPort } from "@mmw-devs/mmw-tools-core";

const BODY_LIMIT = 8 * 1024;
const DEFAULT_TICKET_TTL_MS = 5 * 60 * 1000;

export type ConfirmTicketStatus =
  | "pending"
  | "approved"
  | "denied"
  | "consumed"
  | "expired";

export interface ConfirmTicket {
  ticketId: string;
  fingerprint: string;
  request: ConfirmationRequest;
  status: ConfirmTicketStatus;
  createdAt: number;
  expiresAt: number;
  decisionReason?: string;
}

interface InternalTicket extends ConfirmTicket {
  waiters: Set<(decision: "approved" | "denied") => void>;
}

export interface LoopbackWebOptions {
  feishu: FeishuAuth;
  workspaceLabel?: string;
  logger?: LoggerPort;
  ticketTtlMs?: number;
  onSignInChange?: () => Promise<void> | void;
  now?: () => number;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function confirmationFingerprint(request: Pick<
  ConfirmationRequest,
  "sessionId" | "operationId" | "repo" | "arguments"
>): string {
  const payload = canonicalJson({
    sessionId: request.sessionId,
    operationId: request.operationId,
    repo: request.repo,
    arguments: request.arguments ?? {},
  });
  return createHash("sha256").update(payload).digest("hex");
}

function escapeHtml(value: string): string {
  return String(value).replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      case "'": return "&#39;";
      default: return char;
    }
  });
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

function validToken(value: string | string[] | undefined, expected: string): boolean {
  if (typeof value !== "string" || value.length !== expected.length) return false;
  const a = Buffer.from(value);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > BODY_LIMIT) {
        chunks.length = 0;
        resolve(null);
      } else {
        chunks.push(chunk);
      }
    });
    req.once("end", () => resolve(total > BODY_LIMIT ? null : Buffer.concat(chunks)));
    req.once("error", reject);
    req.once("aborted", () => reject(new Error("request aborted")));
  });
}

function renderLoginPage(opts: {
  workspaceLabel: string;
  csrf: string;
  nonce: string;
}): string {
  const settings = JSON.stringify({ csrf: opts.csrf }).replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>MMW Tools 飞书授权</title><style nonce="${opts.nonce}">
:root{color-scheme:light dark;font-family:system-ui,sans-serif}body{max-width:680px;margin:56px auto;padding:0 24px;line-height:1.65}h1{font-size:26px}code{overflow-wrap:anywhere}button,a.btn{font:inherit;padding:8px 16px;border:1px solid #777;border-radius:8px;cursor:pointer;display:inline-block;text-decoration:none}button{margin:6px 8px 6px 0}button:disabled{opacity:.5;cursor:wait}.card{border:1px solid #8886;border-radius:14px;padding:24px}#message{white-space:pre-wrap}#login-link{display:none;margin:12px 0}small{opacity:.75}#error{color:#d33;white-space:pre-wrap}
</style></head><body><h1>MMW Tools 飞书授权</h1><p>使用飞书账号登录以访问受管理的仓库工具。</p><div class="card">
<small>工作区</small><div><code>${escapeHtml(opts.workspaceLabel)}</code></div>
<p id="message" role="status">正在读取登录状态…</p><p id="error" role="alert"></p>
<button id="login">使用飞书登录</button><button id="refresh">刷新状态</button><button id="logout">退出登录</button>
<div><a id="login-link" class="btn" target="_blank" rel="noopener noreferrer">打开飞书登录</a></div>
</div><p><small>完成授权后返回 Agent 会话即可继续操作。</small></p>
<script nonce="${opts.nonce}">
"use strict";
const settings=${settings};
const el=(id)=>document.getElementById(id);
let pollTimer=null;let generation=0;
function stopPoll(){generation++;if(pollTimer!==null)clearTimeout(pollTimer);pollTimer=null;}
function showError(msg){el("error").textContent=msg||"";}
async function api(url,method="GET",body){
  const res=await fetch(url,{method,headers:{"x-mmw-csrf":settings.csrf,...(method==="POST"?{"content-type":"application/json"}:{})},...(method==="POST"?{body:JSON.stringify(body||{})}:{}),cache:"no-store",credentials:"omit"});
  const data=await res.json().catch(()=>({}));
  if(!res.ok)throw new Error(data.error||("HTTP "+res.status));
  return data;
}
async function refresh(){
  const status=await api("/api/feishu/status");
  el("message").textContent=status.signedIn?"已登录："+(status.member?.name||"飞书用户")+"\\n角色："+(status.roles||[]).join("、"):"尚未登录";
  el("logout").disabled=!status.signedIn;
}
async function poll(expected){
  if(expected!==generation)return;
  try{
    const result=await api("/api/feishu/login/poll","POST",{});
    if(expected!==generation)return;
    if(result.status==="authorized"){
      stopPoll();el("login-link").style.display="none";el("login").disabled=false;await refresh();return;
    }
    if(result.status!=="pending")throw new Error(result.reason||"登录已结束，请重试");
    pollTimer=setTimeout(()=>poll(expected),2000);
  }catch(err){if(expected===generation){stopPoll();el("login").disabled=false;showError(err.message);}}
}
el("login").addEventListener("click",async()=>{
  stopPoll();showError("");el("login").disabled=true;
  try{
    const result=await api("/api/feishu/login/start","POST",{});
    const url=new URL(result.loginUrl);
    if(url.protocol!=="https:"&&url.protocol!=="http:")throw new Error("无效的登录地址");
    el("login-link").href=url.toString();
    el("login-link").style.display="inline-block";
    el("message").textContent="等待浏览器授权…";
    const gen=generation;poll(gen);
  }catch(err){el("login").disabled=false;showError(err.message);}
});
el("refresh").addEventListener("click",()=>refresh().catch((err)=>showError(err.message)));
el("logout").addEventListener("click",async()=>{
  stopPoll();showError("");
  try{await api("/api/feishu/logout","POST",{});await refresh();}catch(err){showError(err.message);}
});
refresh().catch((err)=>showError(err.message));
</script></body></html>`;
}

function renderConfirmPage(opts: {
  ticket: ConfirmTicket;
  csrf: string;
  nonce: string;
}): string {
  const settings = JSON.stringify({
    csrf: opts.csrf,
    ticketId: opts.ticket.ticketId,
  }).replaceAll("<", "\\u003c");
  const argsJson = escapeHtml(JSON.stringify(opts.ticket.request.arguments ?? {}, null, 2));
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>MMW Tools 操作确认</title><style nonce="${opts.nonce}">
:root{color-scheme:light dark;font-family:system-ui,sans-serif}body{max-width:720px;margin:48px auto;padding:0 24px;line-height:1.6}h1{font-size:24px}pre{overflow:auto;padding:12px;border-radius:8px;border:1px solid #8886}.card{border:1px solid #8886;border-radius:14px;padding:24px}.row{margin:8px 0}.label{font-weight:600}button{font:inherit;padding:9px 18px;border:1px solid #777;border-radius:8px;cursor:pointer;margin:10px 10px 0 0}button#approve{border-color:#2a7;background:#2a72}button#deny{border-color:#c44;background:#c442}button:disabled{opacity:.5;cursor:not-allowed}#status{font-weight:600;margin-top:12px}#error{color:#d33}
</style></head><body><h1>MMW Tools 人工确认</h1><div class="card">
<div class="row"><span class="label">操作：</span><code>${escapeHtml(opts.ticket.request.operationName)}</code></div>
<div class="row"><span class="label">仓库：</span><code>${escapeHtml(opts.ticket.request.repo || "(未指定)")}</code></div>
<div class="row"><span class="label">工作区：</span><code>${escapeHtml(opts.ticket.request.workspaceRoot || "(未指定)")}</code></div>
<div class="row"><span class="label">说明：</span>${escapeHtml(opts.ticket.request.reason)}</div>
<div class="row"><span class="label">参数：</span><pre>${argsJson}</pre></div>
<button id="approve">确认执行这一次操作</button><button id="deny">拒绝</button>
<p id="status" role="status">当前状态：${escapeHtml(opts.ticket.status)}</p><p id="error" role="alert"></p>
</div><p><small>该确认票据仅对上述操作和参数生效一次，完成确认后可返回 Agent 会话继续。</small></p>
<script nonce="${opts.nonce}">
"use strict";
const settings=${settings};
const el=(id)=>document.getElementById(id);
function setDone(text){el("approve").disabled=true;el("deny").disabled=true;el("status").textContent=text;}
async function decide(decision){
  el("error").textContent="";el("approve").disabled=true;el("deny").disabled=true;
  try{
    const res=await fetch("/api/confirm/"+encodeURIComponent(settings.ticketId)+"/decide",{
      method:"POST",
      headers:{"x-mmw-csrf":settings.csrf,"content-type":"application/json"},
      body:JSON.stringify({decision}),
      cache:"no-store",
      credentials:"omit"
    });
    const data=await res.json().catch(()=>({}));
    if(!res.ok)throw new Error(data.error||("HTTP "+res.status));
    setDone(decision==="approve"?"已批准，请返回 Agent 会话继续执行。":"已拒绝该操作。");
  }catch(err){
    el("error").textContent=err.message;
    el("approve").disabled=false;el("deny").disabled=false;
  }
}
el("approve").addEventListener("click",()=>decide("approve"));
el("deny").addEventListener("click",()=>decide("deny"));
if(${JSON.stringify(opts.ticket.status)}!=="pending"){setDone("当前状态："+${JSON.stringify(opts.ticket.status)});}
</script></body></html>`;
}

export class LoopbackWebService {
  private readonly feishu: FeishuAuth;
  private readonly workspaceLabel: string;
  private readonly logger: LoggerPort;
  private readonly ticketTtlMs: number;
  private readonly onSignInChange: (() => Promise<void> | void) | undefined;
  private readonly now: () => number;
  private readonly csrf: string;
  private readonly tickets = new Map<string, InternalTicket>();
  private readonly server: ReturnType<typeof createServer>;
  private originValue = "";
  private expectedHost = "";
  private portValue = 0;
  private closed = false;

  private constructor(opts: LoopbackWebOptions) {
    this.feishu = opts.feishu;
    this.workspaceLabel = opts.workspaceLabel ?? "(动态工作区)";
    this.logger = opts.logger ?? { info: () => {}, warn: () => {}, error: () => {} };
    this.ticketTtlMs = opts.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS;
    this.onSignInChange = opts.onSignInChange;
    this.now = opts.now ?? (() => Date.now());
    this.csrf = randomBytes(24).toString("base64url");
    this.server = createServer((req, res) => {
      this.handleRequest(req, res).catch(() => {
        this.logger.warn("mmw-tools: loopback web request failed");
        if (!res.headersSent) sendJson(res, 500, { error: "request failed" });
        else res.end();
      });
    });
    this.server.requestTimeout = 15_000;
    this.server.headersTimeout = 5_000;
    this.server.keepAliveTimeout = 2_000;
    this.server.maxHeadersCount = 40;
  }

  static async start(opts: LoopbackWebOptions): Promise<LoopbackWebService> {
    const service = new LoopbackWebService(opts);
    await new Promise<void>((resolve, reject) => {
      const failed = (err: Error) => reject(err);
      service.server.once("error", failed);
      service.server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
        service.server.off("error", failed);
        resolve();
      });
    });
    const addr = service.server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("failed to resolve loopback web server address");
    }
    service.portValue = addr.port;
    service.expectedHost = `127.0.0.1:${addr.port}`;
    service.originValue = `http://${service.expectedHost}`;
    service.server.unref();
    return service;
  }

  get port(): number {
    return this.portValue;
  }

  get origin(): string {
    return this.originValue;
  }

  get url(): string {
    return `${this.originValue}/`;
  }

  get csrfToken(): string {
    return this.csrf;
  }

  private pruneExpired(): void {
    const current = this.now();
    for (const [id, ticket] of this.tickets.entries()) {
      if (ticket.expiresAt <= current) {
        if (ticket.status === "pending") {
          ticket.status = "expired";
          for (const waiter of ticket.waiters) waiter("denied");
          ticket.waiters.clear();
        }
        if (current - ticket.expiresAt > this.ticketTtlMs) {
          this.tickets.delete(id);
        }
      }
    }
  }

  private snapshot(ticket: InternalTicket): ConfirmTicket {
    return {
      ticketId: ticket.ticketId,
      fingerprint: ticket.fingerprint,
      request: ticket.request,
      status: ticket.status,
      createdAt: ticket.createdAt,
      expiresAt: ticket.expiresAt,
      ...(ticket.decisionReason ? { decisionReason: ticket.decisionReason } : {}),
    };
  }

  confirmUrlFor(ticketId: string): string {
    return `${this.originValue}/confirm/${encodeURIComponent(ticketId)}`;
  }

  consumeApprovedTicket(fingerprint: string): ConfirmTicket | null {
    this.pruneExpired();
    const current = this.now();
    for (const ticket of this.tickets.values()) {
      if (
        ticket.fingerprint === fingerprint &&
        ticket.status === "approved" &&
        ticket.expiresAt > current
      ) {
        ticket.status = "consumed";
        return this.snapshot(ticket);
      }
    }
    return null;
  }

  consumeTicketById(ticketId: string): boolean {
    this.pruneExpired();
    const ticket = this.tickets.get(ticketId);
    if (!ticket || ticket.status !== "approved" || ticket.expiresAt <= this.now()) {
      return false;
    }
    ticket.status = "consumed";
    return true;
  }

  createOrReusePendingTicket(
    fingerprint: string,
    request: ConfirmationRequest
  ): { ticket: ConfirmTicket; url: string; reused: boolean } {
    this.pruneExpired();
    const current = this.now();
    for (const existing of this.tickets.values()) {
      if (
        existing.fingerprint === fingerprint &&
        existing.status === "pending" &&
        existing.expiresAt > current
      ) {
        return {
          ticket: this.snapshot(existing),
          url: this.confirmUrlFor(existing.ticketId),
          reused: true,
        };
      }
    }

    const ticketId = randomBytes(24).toString("hex");
    const created: InternalTicket = {
      ticketId,
      fingerprint,
      request,
      status: "pending",
      createdAt: current,
      expiresAt: current + this.ticketTtlMs,
      waiters: new Set(),
    };
    this.tickets.set(ticketId, created);
    return {
      ticket: this.snapshot(created),
      url: this.confirmUrlFor(ticketId),
      reused: false,
    };
  }

  waitForTicketDecision(
    ticketId: string,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<"approved" | "denied" | "timeout" | "aborted"> {
    this.pruneExpired();
    const ticket = this.tickets.get(ticketId);
    if (!ticket) return Promise.resolve("denied");
    if (ticket.status === "approved") return Promise.resolve("approved");
    if (ticket.status !== "pending") return Promise.resolve("denied");
    if (signal?.aborted) return Promise.resolve("aborted");

    return new Promise((resolve) => {
      let settled = false;
      const done = (outcome: "approved" | "denied" | "timeout" | "aborted") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ticket.waiters.delete(onDecision);
        signal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      const onDecision = (decision: "approved" | "denied") => done(decision);
      const onAbort = () => done("aborted");
      const timer = setTimeout(() => done("timeout"), timeoutMs);
      timer.unref?.();
      ticket.waiters.add(onDecision);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const nonce = randomBytes(16).toString("base64");
    res.setHeader("cache-control", "no-store");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader(
      "content-security-policy",
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`
    );

    const address = req.socket.remoteAddress ?? "";
    const hostCount = req.rawHeaders.filter(
      (_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === "host"
    ).length;
    if (
      !this.originValue ||
      hostCount !== 1 ||
      req.headers.host !== this.expectedHost ||
      !["127.0.0.1", "::ffff:127.0.0.1"].includes(address) ||
      req.headers["sec-fetch-site"] === "cross-site" ||
      (req.headers.origin !== undefined && req.headers.origin !== this.originValue)
    ) {
      req.resume();
      sendJson(res, 403, { error: "forbidden" });
      return;
    }

    if (
      typeof req.url !== "string" ||
      !req.url.startsWith("/") ||
      req.url.startsWith("//") ||
      req.url.length > 4096
    ) {
      req.resume();
      sendJson(res, 400, { error: "invalid request target" });
      return;
    }

    const url = new URL(req.url, this.originValue);
    if (url.origin !== this.originValue || url.search || url.hash) {
      req.resume();
      sendJson(res, 400, { error: "invalid request target" });
      return;
    }

    this.pruneExpired();

    // HTML entry: login page
    if (url.pathname === "/") {
      if (req.method !== "GET") {
        req.resume();
        res.setHeader("allow", "GET");
        sendJson(res, 405, { error: "method not allowed" });
        return;
      }
      req.resume();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(renderLoginPage({ workspaceLabel: this.workspaceLabel, csrf: this.csrf, nonce }));
      return;
    }

    // HTML entry: confirmation page
    const confirmPageMatch = /^\/confirm\/([a-f0-9]{48})$/.exec(url.pathname);
    if (confirmPageMatch) {
      if (req.method !== "GET") {
        req.resume();
        res.setHeader("allow", "GET");
        sendJson(res, 405, { error: "method not allowed" });
        return;
      }
      const ticket = this.tickets.get(confirmPageMatch[1]);
      if (!ticket) {
        req.resume();
        sendJson(res, 404, { error: "confirmation ticket not found" });
        return;
      }
      req.resume();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(renderConfirmPage({ ticket: this.snapshot(ticket), csrf: this.csrf, nonce }));
      return;
    }

    // Route dispatch for API endpoints
    const feishuMethod = this.feishuApiMethod(url.pathname);
    const confirmGetMatch = /^\/api\/confirm\/([a-f0-9]{48})$/.exec(url.pathname);
    const confirmDecideMatch = /^\/api\/confirm\/([a-f0-9]{48})\/decide$/.exec(url.pathname);

    if (!feishuMethod && !confirmGetMatch && !confirmDecideMatch) {
      req.resume();
      sendJson(res, 404, { error: "not found" });
      return;
    }

    const expectedMethod = feishuMethod ?? (confirmDecideMatch ? "POST" : "GET");
    if (req.method !== expectedMethod) {
      req.resume();
      res.setHeader("allow", expectedMethod);
      sendJson(res, 405, { error: "method not allowed" });
      return;
    }

    if (
      !validToken(req.headers["x-mmw-csrf"], this.csrf) ||
      (expectedMethod === "POST" && req.headers.origin !== this.originValue)
    ) {
      req.resume();
      sendJson(res, 403, { error: "forbidden" });
      return;
    }

    let parsedBody: Record<string, unknown> = {};
    if (expectedMethod === "POST") {
      const contentType = req.headers["content-type"]?.split(";")[0].trim().toLowerCase();
      if (contentType !== "application/json") {
        req.resume();
        sendJson(res, 415, { error: "JSON body required" });
        return;
      }
      if (Number(req.headers["content-length"] ?? 0) > BODY_LIMIT) {
        req.resume();
        sendJson(res, 413, { error: "request body too large" });
        return;
      }
      const body = await readBody(req);
      if (body === null) {
        sendJson(res, 413, { error: "request body too large" });
        return;
      }
      if (body.length > 0) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(body.toString("utf8"));
        } catch {
          sendJson(res, 400, { error: "invalid JSON" });
          return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          sendJson(res, 400, { error: "JSON object required" });
          return;
        }
        parsedBody = parsed as Record<string, unknown>;
      }
    } else {
      req.resume();
    }

    // Feishu API endpoints
    if (url.pathname === "/api/feishu/status") {
      const view = await this.feishu.view();
      sendJson(res, 200, {
        signedIn: view.signedIn,
        authServiceUrl: view.authServiceUrl,
        ...(view.member ? { member: view.member } : {}),
        roles: view.roles,
        expiresAt: view.expiresAt,
        secondsRemaining: view.secondsRemaining,
      });
      return;
    }
    if (url.pathname === "/api/feishu/login/start") {
      try {
        const started = await this.feishu.begin();
        sendJson(res, 200, {
          ok: true,
          loginUrl: started.loginUrl,
          expiresAt: started.expiresAt,
        });
      } catch (err) {
        sendJson(res, 502, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }
    if (url.pathname === "/api/feishu/login/poll") {
      try {
        const result = await this.feishu.poll();
        if (result.status === "authorized") {
          await this.onSignInChange?.();
        }
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, {
          status: "denied",
          reason: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }
    if (url.pathname === "/api/feishu/logout") {
      await this.feishu.logout();
      await this.onSignInChange?.();
      sendJson(res, 200, { ok: true });
      return;
    }

    // Confirmation API endpoints
    if (confirmGetMatch) {
      const ticket = this.tickets.get(confirmGetMatch[1]);
      if (!ticket) {
        sendJson(res, 404, { error: "confirmation ticket not found" });
        return;
      }
      sendJson(res, 200, this.snapshot(ticket));
      return;
    }

    if (confirmDecideMatch) {
      const ticket = this.tickets.get(confirmDecideMatch[1]);
      if (!ticket) {
        sendJson(res, 404, { error: "confirmation ticket not found" });
        return;
      }
      if (ticket.status === "expired" || ticket.expiresAt <= this.now()) {
        ticket.status = "expired";
        sendJson(res, 410, { error: "confirmation ticket expired" });
        return;
      }
      if (ticket.status !== "pending") {
        sendJson(res, 409, { error: `confirmation ticket already ${ticket.status}` });
        return;
      }
      const decision = parsedBody.decision;
      if (decision !== "approve" && decision !== "deny") {
        sendJson(res, 400, { error: 'decision must be "approve" or "deny"' });
        return;
      }
      ticket.status = decision === "approve" ? "approved" : "denied";
      if (typeof parsedBody.reason === "string" && parsedBody.reason.length > 0) {
        ticket.decisionReason = parsedBody.reason.slice(0, 300);
      }
      const waiters = [...ticket.waiters];
      ticket.waiters.clear();
      for (const waiter of waiters) {
        waiter(decision === "approve" ? "approved" : "denied");
      }
      sendJson(res, 200, { ok: true, status: ticket.status });
    }
  }

  private feishuApiMethod(pathname: string): "GET" | "POST" | null {
    if (pathname === "/api/feishu/status") return "GET";
    if (
      pathname === "/api/feishu/login/start" ||
      pathname === "/api/feishu/login/poll" ||
      pathname === "/api/feishu/logout"
    ) {
      return "POST";
    }
    return null;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const ticket of this.tickets.values()) {
      for (const waiter of ticket.waiters) waiter("denied");
      ticket.waiters.clear();
    }
    this.tickets.clear();
    await new Promise<void>((resolve, reject) => {
      this.server.close((err) => (err ? reject(err) : resolve()));
      this.server.closeAllConnections();
    });
  }
}
