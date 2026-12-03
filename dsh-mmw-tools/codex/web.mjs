import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { API } from "../lib/shared/api-paths.js";

const BODY_LIMIT = 8 * 1024;
const KNOWN_ROUTES = new Set(Object.values(API));
const POST_ROUTES = new Set([API.feishuLoginStart, API.feishuLoginPoll, API.feishuLogout]);

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function json(res, status, value) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

function validToken(value, expected) {
  if (typeof value !== "string" || value.length !== expected.length) return false;
  const actualBytes = Buffer.from(value);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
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

function page({ workspace, csrf, nonce }) {
  const settings = JSON.stringify({ csrf, api: API }).replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>MMW Tools 授权</title><style nonce="${nonce}">
:root{color-scheme:light dark;font-family:system-ui,sans-serif}body{max-width:680px;margin:64px auto;padding:0 24px;line-height:1.65}h1{font-size:28px}code{overflow-wrap:anywhere}button,a.login{font:inherit;padding:9px 16px;border:1px solid #777;border-radius:8px;cursor:pointer}button{margin:6px 8px 6px 0}button:disabled{opacity:.5;cursor:wait}.card{border:1px solid #8886;border-radius:16px;padding:24px}#message{white-space:pre-wrap}#login-link{display:none;margin:12px 0}small{opacity:.7}#error{color:#d44;white-space:pre-wrap}
</style></head><body><h1>MMW Tools 授权</h1><p>此页面为当前工作区完成飞书登录。</p><div class="card">
<small>工作区</small><div><code>${escapeHtml(workspace)}</code></div><p id="message" role="status">正在读取登录状态…</p><p id="error" role="alert"></p>
<button id="login">使用飞书登录</button><button id="refresh">刷新状态</button><button id="logout">退出登录</button>
<div><a id="login-link" class="login" target="_blank" rel="noopener noreferrer">打开飞书登录</a></div>
</div><p><small>完成授权后回到 Codex，查看 MMW Tools 状态并选择仓库。</small></p>
<script nonce="${nonce}">
"use strict";
const settings=${settings};
const el=(id)=>document.getElementById(id);
let pollTimer=null;
let generation=0;
function stopPoll(){generation++;if(pollTimer!==null)clearTimeout(pollTimer);pollTimer=null;}
function error(message){el("error").textContent=message||"";}
async function request(url,method="GET"){
  const response=await fetch(url,{method,headers:{"x-mmw-csrf":settings.csrf,...(method==="POST"?{"content-type":"application/json"}:{})},...(method==="POST"?{body:"{}"}:{}),cache:"no-store",credentials:"omit"});
  if(!response.ok)throw new Error("本地授权服务返回 "+response.status+"；请刷新页面重试。");
  return response.json();
}
async function refresh(){
  const status=await request(settings.api.feishuStatus);
  el("message").textContent=status.signedIn?"已登录："+(status.member?.name||"飞书用户")+"\\n角色："+(status.roles||[]).join("、"):"尚未登录";
  el("logout").disabled=!status.signedIn;
}
async function poll(expected){
  if(expected!==generation)return;
  try{
    const result=await request(settings.api.feishuLoginPoll,"POST");
    if(expected!==generation)return;
    if(result.status==="authorized"){
      stopPoll();el("login-link").style.display="none";el("login").disabled=false;await refresh();return;
    }
    if(result.status!=="pending")throw new Error(result.reason||result.error||"本次登录已结束，请重新登录。");
    pollTimer=setTimeout(()=>poll(expected),2000);
  }catch(err){if(expected===generation){stopPoll();el("login").disabled=false;error(err.message);}}
}
el("login").addEventListener("click",async()=>{
  stopPoll();error("");el("login").disabled=true;
  try{
    const result=await request(settings.api.feishuLoginStart,"POST");
    if(!result.ok)throw new Error(result.error||"无法开始登录");
    const url=new URL(result.loginUrl);
    if(url.protocol!=="https:"||url.username||url.password)throw new Error("授权服务没有返回有效的 HTTPS 登录地址。");
    el("login-link").href=url.href;el("login-link").style.display="inline-block";
    el("message").textContent="点击下方链接完成飞书登录，本页会自动更新状态。";
    pollTimer=setTimeout(()=>poll(generation),1000);
  }catch(err){el("login").disabled=false;error(err.message);}
});
el("refresh").addEventListener("click",()=>refresh().catch(err=>error(err.message)));
el("logout").addEventListener("click",async()=>{
  stopPoll();error("");el("login").disabled=false;el("login-link").style.display="none";
  try{await request(settings.api.feishuLogout,"POST");await refresh();}catch(err){error(err.message);}
});
addEventListener("pagehide",stopPoll);
refresh().catch(err=>error(err.message));
</script></body></html>`;
}

/** Operator-only loopback browser surface for the original plugin's routes. */
export async function createLocalWeb({ workspace, logger = console } = {}) {
  const routes = new Map();
  const csrf = randomBytes(32).toString("hex");
  const nonce = randomBytes(18).toString("base64");
  let origin;
  let expectedHost;
  let closed = false;
  const server = createServer((req, res) => {
    const task = async () => {
      res.setHeader("cache-control", "no-store");
      res.setHeader("pragma", "no-cache");
      res.setHeader("referrer-policy", "no-referrer");
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("x-frame-options", "DENY");
      res.setHeader("content-security-policy", `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`);
      const address = req.socket.remoteAddress;
      const hostCount = req.rawHeaders.filter((header, i) => i % 2 === 0 && header.toLowerCase() === "host").length;
      if (!origin || hostCount !== 1 || req.headers.host !== expectedHost ||
          !["127.0.0.1", "::ffff:127.0.0.1"].includes(address) ||
          req.headers["sec-fetch-site"] === "cross-site" ||
          (req.headers.origin !== undefined && req.headers.origin !== origin)) {
        req.resume();json(res, 403, { error: "forbidden" });return;
      }
      if (typeof req.url !== "string" || !req.url.startsWith("/") || req.url.startsWith("//") || req.url.length > 4096) {
        req.resume();json(res, 400, { error: "invalid request target" });return;
      }
      const url = new URL(req.url, origin);
      if (url.origin !== origin || url.search || url.hash) {
        req.resume();json(res, 400, { error: "invalid request target" });return;
      }
      if (req.method === "GET" && url.pathname === "/") {
        req.resume();res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(page({ workspace, csrf, nonce }));return;
      }
      if (!KNOWN_ROUTES.has(url.pathname)) {
        req.resume();json(res, 404, { error: "not found" });return;
      }
      const expectedMethod = POST_ROUTES.has(url.pathname) ? "POST" : "GET";
      if (req.method !== expectedMethod) {
        req.resume();res.setHeader("allow", expectedMethod);json(res, 405, { error: "method not allowed" });return;
      }
      if (!validToken(req.headers["x-mmw-csrf"], csrf) ||
          (expectedMethod === "POST" && req.headers.origin !== origin)) {
        req.resume();json(res, 403, { error: "forbidden" });return;
      }
      if (expectedMethod === "POST" && req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
        req.resume();json(res, 415, { error: "JSON body required" });return;
      }
      if (Number(req.headers["content-length"] ?? 0) > BODY_LIMIT) {
        req.resume();json(res, 413, { error: "request body too large" });return;
      }
      const body = await readBody(req);
      if (body === null) { json(res, 413, { error: "request body too large" });return; }
      if (expectedMethod === "POST" && body.length) {
        let parsed;
        try { parsed = JSON.parse(body.toString("utf8")); } catch { json(res, 400, { error: "invalid JSON" });return; }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          json(res, 400, { error: "JSON object required" });return;
        }
      }
      const route = routes.get(url.pathname);
      if (!route) { json(res, 503, { error: "authorization service is starting" });return; }
      const request = {
        socket: req.socket, headers: req.headers, method: req.method, url: req.url,
        async *[Symbol.asyncIterator]() { if (body.length) yield body; },
      };
      await route.handler(request, res);
      if (!res.writableEnded) res.end();
    };
    task().catch(() => {
      logger.warn?.("mmw-tools: local authorization request failed");
      if (!res.headersSent) json(res, 500, { error: "authorization request failed" });
      else res.end();
    });
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 2_000;
  server.maxHeadersCount = 40;
  await new Promise((resolve, reject) => {
    const failed = (err) => reject(err);
    server.once("error", failed);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      server.off("error", failed);resolve();
    });
  });
  const port = server.address().port;
  expectedHost = `127.0.0.1:${port}`;
  origin = `http://${expectedHost}`;
  server.unref();
  return {
    service: {
      port,
      register(route) {
        if (closed || route?.kind !== "exact" || !KNOWN_ROUTES.has(route.path) || typeof route.handler !== "function") {
          throw new Error("unsupported local authorization route");
        }
        if (routes.has(route.path)) throw new Error("duplicate local authorization route");
        routes.set(route.path, route);
        return () => { if (routes.get(route.path) === route) routes.delete(route.path); };
      },
    },
    url: `${origin}/`,
    async close() {
      if (closed) return;
      closed = true;routes.clear();
      await new Promise((resolve, reject) => {
        server.close((err) => err ? reject(err) : resolve());
        server.closeAllConnections();
      });
    },
  };
}
