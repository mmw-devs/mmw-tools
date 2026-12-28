#!/usr/bin/env node
/**
 * broker/tests/server.test.mjs
 *
 * Drives the HTTP layer end to end against a real listening socket on
 * loopback — still fully offline: GitHub is a stub inside the core.
 *
 * This is the only test that exercises the whole broker lifecycle as a
 * client would: start → authorize → poll → mint → revoke.
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BROKER = path.resolve(__dirname, "..");
const { BrokerCore } = await import(pathToFileURL(path.join(BROKER, "core.mjs")).href);
const { createBrokerServer } = await import(pathToFileURL(path.join(BROKER, "server.mjs")).href);

let pass = 0;
let fail = 0;
const ok = (l) => {
  pass++;
  console.log(`  PASS  ${l}`);
};
const bad = (l, d) => {
  fail++;
  console.error(`  FAIL  ${l}${d ? `: ${d}` : ""}`);
};
function eq(a, w, label) {
  if (a === w) ok(`${label} = ${JSON.stringify(w)}`);
  else bad(label, `expected ${JSON.stringify(w)}, got ${JSON.stringify(a)}`);
}
function truthy(v, label, detail) {
  if (v) ok(label);
  else bad(label, detail ?? "expected truthy");
}

/* ---------------- fixtures ---------------- */

const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function fakeGithub({ membership = "active" } = {}) {
  const state = { membership, login: "octocat" };
  const impl = async (url) => {
    const u = String(url);
    if (u.includes("/login/oauth/access_token")) return json({ access_token: "user-token-abc" });
    if (u.endsWith("/user")) return json({ login: state.login });
    if (String(url).includes("/orgs/") && String(url).includes("/members/")) {
      // GitHub answers 204 with no body for a member, 404 otherwise.
      return state.membership === "none" ? json({ message: "Not Found" }, 404) : json({}, 204);
    }
    return json({ message: "unexpected" }, 500);
  };
  return { impl, state };
}

function makeCore(overrides = {}) {
  const gh = fakeGithub();
  const core = new BrokerCore({
    appId: 5469681,
    privateKeyPem: "injected-mint-so-unused",
    installationId: 1,
    clientId: "Iv23.test",
    clientSecret: "shhh-client-secret",
    publicUrl: "https://race-ops-broker.mmw-team.icu",
    owner: "mmw-devs",
    repo: "ffxiv-race-ops",
    fetchImpl: gh.impl,
    mintInstallationToken: async () => ({
      token: "ghs_installationtoken",
      expiresAt: Date.now() + 3_600_000,
      permissions: { contents: "write" },
    }),
    ...overrides,
  });
  return { core, gh };
}

async function withServer(coreOpts, run, serverOpts = {}) {
  const { core } = makeCore(coreOpts);
  let ip = "10.0.0.1";
  const server = createBrokerServer(core, {
    clientIp: () => ip,
    ...serverOpts,
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run({ base, core, setIp: (v) => (ip = v) });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const get = (base, p) => fetch(base + p, { redirect: "manual" });
const post = (base, p, opts = {}) =>
  fetch(base + p, { method: "POST", redirect: "manual", ...opts });

/* ============================================================== */
console.log("\n--- /health ---");
await withServer({}, async ({ base }) => {
  const res = await get(base, "/health");
  eq(res.status, 200, "health status");
  const body = await res.json();
  eq(body.ok, true, "ok flag");
  eq(body.repository, "mmw-devs/ffxiv-race-ops", "repository reported");
  eq(body.appId, 5469681, "app id reported");
  truthy(!("installationToken" in body), "no token field");
  truthy(JSON.stringify(body).length < 300, "health stays small");
  truthy(!JSON.stringify(body).includes("shhh-client-secret"), "the client secret is not exposed");
});

console.log("\n--- repo policy over HTTP ---");
await withServer({}, async ({ base, core }) => {
  let seenToken = null;
  core.repoPolicy = async (repoKey, options) => {
    seenToken = options.feishuToken;
    return {
      repository: repoKey,
      path: ".dsh-mmw-tools.yaml",
      sha: "policy-sha",
      rules: {
        allowlistPaths: ["src/data/**"],
        denylistPaths: ["AGENTS.md"],
        branchPrefix: "content/",
        preflight: { cmd: "pnpm build", timeoutSeconds: 300 },
        bootstrap: { cmd: "", whenMissing: "node_modules", timeoutSeconds: 600 },
        prDefaultDraft: true,
      },
    };
  };
  const res = await fetch(base + "/repo-policy?repo=mmw-devs/xivstrat-relay", {
    headers: { "x-mmw-feishu-token": "feishu-token" },
  });
  eq(res.status, 200, "repo policy status");
  const body = await res.json();
  eq(body.repository, "mmw-devs/xivstrat-relay", "policy names the repository");
  eq(body.rules.branchPrefix, "content/", "policy rules are returned");
  eq(seenToken, "feishu-token", "the Feishu token reaches the core");
});

console.log("\n--- unknown endpoint ---");
await withServer({}, async ({ base }) => {
  const res = await get(base, "/nope");
  eq(res.status, 404, "unknown path is 404");
  eq((await res.json()).error, "not-found", "error body is machine-readable");
});

console.log("\n--- full lifecycle over HTTP ---");
await withServer({}, async ({ base }) => {
  const started = await (await post(base, "/session/start")).json();
  truthy(started.state, "state issued");
  truthy(started.pollSecret, "pollSecret issued");
  truthy(started.loginUrl.startsWith("https://race-ops-broker.mmw-team.icu"), "loginUrl points at the broker");

  const redirect = await get(base, `/auth/github/start?state=${encodeURIComponent(started.state)}`);
  eq(redirect.status, 302, "browser entry redirects");
  const location = redirect.headers.get("location") ?? "";
  truthy(location.startsWith("https://github.com/login/oauth/authorize"), "redirect goes to GitHub");
  truthy(location.includes("redirect_uri=https%3A%2F%2Frace-ops-broker.mmw-team.icu%2Fauth%2Fgithub%2Fcallback"), "callback is the broker's own URL");

  const pending = await (await get(base, `/session/${encodeURIComponent(started.state)}?secret=${encodeURIComponent(started.pollSecret)}`)).json();
  eq(pending.status, "pending", "poll reports pending before the browser returns");

  const cb = await get(base, `/auth/github/callback?code=abc&state=${encodeURIComponent(started.state)}`);
  eq(cb.status, 200, "callback renders a page");
  const cbBody = await cb.text();
  truthy(cbBody.includes("octocat"), "the page names the account");
  truthy(!cbBody.includes("user-token-abc"), "the user token is never rendered");

  const authorized = await (await get(base, `/session/${encodeURIComponent(started.state)}?secret=${encodeURIComponent(started.pollSecret)}`)).json();
  eq(authorized.status, "authorized", "poll returns authorized");
  truthy(authorized.sessionToken, "session token delivered");

  const again = await (await get(base, `/session/${encodeURIComponent(started.state)}?secret=${encodeURIComponent(started.pollSecret)}`)).json();
  eq(again.status, "expired", "the state cannot deliver twice");

  const noAuth = await post(base, "/installation-token");
  eq(noAuth.status, 401, "minting without a bearer is 401");

  const minted = await post(base, "/installation-token", {
    headers: { Authorization: `Bearer ${authorized.sessionToken}` },
  });
  eq(minted.status, 200, "minting with a session works");
  const mintedBody = await minted.json();
  eq(mintedBody.token, "ghs_installationtoken", "installation token returned");
  eq(mintedBody.repository, "mmw-devs/ffxiv-race-ops", "repository pinned in the reply");

  const revoked = await post(base, "/session/revoke", {
    headers: { Authorization: `Bearer ${authorized.sessionToken}` },
  });
  eq((await revoked.json()).revoked, true, "revoke succeeds");

  const afterRevoke = await post(base, "/installation-token", {
    headers: { Authorization: `Bearer ${authorized.sessionToken}` },
  });
  eq(afterRevoke.status, 401, "a revoked session cannot mint");
});

console.log("\n--- the Feishu header mints without a GitHub session ---");
{
  const authCalls = [];
  const authImpl = async (url, init = {}) => {
    authCalls.push(String(url));
    const p = new URL(String(url)).pathname;
    if (p === "/v1/me") return json({ id: "ou_zhangsan", name: "张三" });
    if (p === "/v1/agent/routes") {
      return json({
        allowedOperations: ["race-ops.repo_read", "race-ops.repo_edit", "race-ops.pr_create"],
      });
    }
    return json({ message: "unexpected" }, 500);
  };
  await withServer(
    {
      authUrl: "https://auth.example",
      fetchImpl: authImpl,
      mintInstallationToken: async (opts = {}) => ({
        token: "ghs_feishu_http",
        expiresAt: Date.now() + 3_600_000,
        permissions: opts.permissions,
      }),
    },
    async ({ base }) => {
      const res = await post(base, "/installation-token", {
        headers: { "x-mmw-feishu-token": "fs-plugin-token" },
      });
      eq(res.status, 200, "a Feishu header alone mints a token");
      const body = await res.json();
      eq(body.token, "ghs_feishu_http", "the minted token is returned");
      eq(body.authMode, "feishu", "the reply names the Feishu path");
      eq(body.scope, "read", "client tokens are read-only even for an editor");
      eq(body.login, "张三", "the Feishu identity is returned");
      eq(body.permissions?.contents, "read", "the token is scoped to contents:read");
      eq(authCalls.length, 2, "the broker verified the token with the auth core");
    }
  );
}
{
  const authImpl = async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/me") return json({ id: "ou_nobody", name: "nobody" });
    if (p === "/v1/agent/routes") return json({ allowedOperations: [] });
    return json({ message: "unexpected" }, 500);
  };
  await withServer(
    { authUrl: "https://auth.example", fetchImpl: authImpl },
    async ({ base }) => {
      const res = await post(base, "/installation-token", {
        headers: { "x-mmw-feishu-token": "fs-plugin-token" },
      });
      eq(res.status, 403, "a role with no access is refused over HTTP");
      eq((await res.json()).error, "feishu-no-access", "the refusal is machine-readable");
    }
  );
}

console.log("\n--- denial renders a page, and issues nothing ---");
await withServer({ fetchImpl: fakeGithub({ membership: "none" }).impl }, async ({ base }) => {
  const started = await (await post(base, "/session/start")).json();
  const res = await get(base, `/auth/github/callback?code=abc&state=${encodeURIComponent(started.state)}`);
  eq(res.status, 403, "a non-member is refused at the callback");
  const body = await res.text();
  truthy(body.includes("没有使用权限"), "the page explains it in plain language");
  truthy(!body.includes("sessionToken"), "no token is rendered");

  const polled = await (await get(base, `/session/${encodeURIComponent(started.state)}?secret=${encodeURIComponent(started.pollSecret)}`)).json();
  eq(polled.status, "denied", "the poller learns the reason");
  truthy(/not-a-member/.test(polled.reason ?? ""), "the reason names the org");
});

console.log("\n--- github error param is swallowed safely ---");
await withServer({}, async ({ base }) => {
  const res = await get(base, "/auth/github/callback?error=access_denied&state=x");
  eq(res.status, 400, "error param yields 400");
  truthy((await res.text()).includes("授权未完成"), "the page explains it in plain language");
});

console.log("\n--- a stalled GitHub does not stall the browser (the 504 regression) ---");
// 2026-10-29: the callback awaited GitHub, the cross-border path stalled,
// nginx hit proxy_read_timeout 20s and the user got "504 Gateway Time-out"
// instead of a login. The browser must be answered even when the exchange
// never finishes.
await withServer(
  { fetchImpl: () => new Promise(() => {}), githubAttempts: 1 },
  async ({ base }) => {
    const started = await (await post(base, "/session/start")).json();
    const t = Date.now();
    const res = await get(base, `/auth/github/callback?code=abc&state=${encodeURIComponent(started.state)}`);
    const elapsed = Date.now() - t;
    eq(res.status, 200, "the browser gets a page while GitHub is still thinking");
    truthy(elapsed < 2000, `answered in ${elapsed}ms, well inside nginx's 20s`);
    const body = await res.text();
    truthy(body.includes("正在确认身份"), "the page says the check continues in the background");
    truthy(!body.includes("504"), "no gateway error in the page");

    const polled = await (await get(base, `/session/${encodeURIComponent(started.state)}?secret=${encodeURIComponent(started.pollSecret)}`)).json();
    eq(polled.status, "pending", "the poller is still waiting, not told to give up");
  },
  { browserWaitMs: 25 }
);

console.log("\n--- a failed exchange reaches the poller instead of hanging ---");
await withServer({ fetchImpl: async () => { throw new TypeError("fetch failed"); }, githubAttempts: 1 }, async ({ base }) => {
  const started = await (await post(base, "/session/start")).json();
  const res = await get(base, `/auth/github/callback?code=abc&state=${encodeURIComponent(started.state)}`);
  eq(res.status, 502, "the browser is told the check failed");
  truthy((await res.text()).includes("授权校验失败"), "the page explains it in plain language");

  const polled = await (await get(base, `/session/${encodeURIComponent(started.state)}?secret=${encodeURIComponent(started.pollSecret)}`)).json();
  eq(polled.status, "denied", "the poller learns it failed");
  truthy(/github-unreachable/.test(polled.reason ?? ""), "the reason names the cause");
});

console.log("\n--- a stale link says so instead of erroring ---");
await withServer({}, async ({ base }) => {
  const res = await get(base, "/auth/github/callback?code=abc&state=never-issued");
  eq(res.status, 400, "an unknown state is refused");
  truthy((await res.text()).includes("已过期或已被使用"), "the page says why");
});

console.log("\n--- behind nginx, each user gets their own rate-limit bucket ---");
{
  const core = makeCore().core;
  const server = createBrokerServer(core); // default clientIp: X-Forwarded-For
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const b = `http://127.0.0.1:${server.address().port}`;
  const hit = (ip) => fetch(`${b}/health`, { headers: { "x-forwarded-for": ip } });
  try {
    for (let i = 0; i < 60; i++) await hit("203.0.113.7");
    const capped = await hit("203.0.113.7");
    eq(capped.status, 429, "the 61st request from one address is limited");
    const neighbour = await hit("203.0.113.8");
    eq(neighbour.status, 200, "another user is unaffected");
  } finally {
    await new Promise((r) => server.close(r));
  }
}

console.log("\n--- poll secret is enforced over HTTP ---");
await withServer({}, async ({ base }) => {
  const started = await (await post(base, "/session/start")).json();
  const noSecret = await get(base, `/session/${encodeURIComponent(started.state)}`);
  eq(noSecret.status, 400, "a poll without a secret is refused");

  const wrong = await get(base, `/session/${encodeURIComponent(started.state)}?secret=wrong`);
  eq(wrong.status, 401, "a wrong secret is refused");
});

console.log("\n--- rate limiting ---");
{
  // The limiter is injected at construction, so this block builds its own
  // server rather than reusing withServer().
  const core = makeCore().core;
  let n = 0;
  const server = createBrokerServer(core, {
    clientIp: () => "10.9.9.9",
    limiter: { allow: () => ++n <= 3, sweep: () => {} },
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const b = `http://127.0.0.1:${server.address().port}`;
  try {
    for (let i = 0; i < 3; i++) {
      const r = await get(b, "/health");
      eq(r.status, 200, `request ${i + 1} allowed`);
    }
    const limited = await get(b, "/health");
    eq(limited.status, 429, "the next request is rate limited");
    eq((await limited.json()).error, "rate-limited", "429 carries a machine-readable error");
  } finally {
    await new Promise((r) => server.close(r));
  }
}

console.log("\n--- write proxy over HTTP ---");
await withServer({}, async ({ base }) => {
  const res = await post(base, "/v1/write/repo_edit", {
    headers: { "content-type": "application/json", "x-mmw-feishu-token": "fs" },
    body: JSON.stringify({
      branch: "content/x",
      base_sha: "a".repeat(40),
      message: "m",
      edits: [],
    }),
  });
  eq(res.status, 503, "the write proxy is off by default");
  eq((await res.json()).error, "write-disabled", "the refusal is machine-readable");
});
await withServer({ writeEnabled: true }, async ({ base }) => {
  const res = await post(base, "/v1/write/no-such-op", {
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  eq(res.status, 404, "an unknown write endpoint is 404");
  eq((await res.json()).error, "not-found", "the 404 is machine-readable");
});

console.log("\n--- read proxy over HTTP ---");
await withServer({}, async ({ base }) => {
  const res = await get(base, "/v1/read/base-sha?ref=main");
  eq(res.status, 503, "the read proxy is off by default");
  eq((await res.json()).error, "read-disabled", "the refusal is machine-readable");
});
await withServer({ readEnabled: true, readCache: { baseSha: async () => "a".repeat(40) } }, async ({ base }) => {
  const res = await get(base, "/v1/read/base-sha?ref=main");
  eq(res.status, 401, "a read without a credential is refused");
  eq((await res.json()).error, "read-credential-required", "the read refusal is machine-readable");
});

console.log("\n--- strong confirmation over HTTP ---");
{
  const makeResp = (body, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  await withServer(
    {
      writeEnabled: true,
      strongConfirmMode: "all",
      authUrl: "https://auth.example",
      authSharedSecret: "s3cret",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/v1/me")) {
          return makeResp({ id: "ou_op", name: "Operator", roles: ["operator"] });
        }
        if (u.includes("/v1/agent/routes")) {
          return makeResp({ allowedOperations: ["race-ops.pr_close", "race-ops.pr_merge"] });
        }
        const p = new URL(u).pathname;
        if (p.endsWith("/pulls/11")) {
          return makeResp({
            number: 11,
            state: "open",
            head: { ref: "content/x", sha: "a".repeat(40) },
            base: { ref: "main" },
            html_url: "https://github.com/mmw-devs/ffxiv-race-ops/pull/11",
          });
        }
        return makeResp({}, 404);
      },
      mintInstallationToken: async () => ({
        token: "ghs_write",
        expiresAt: Date.now() + 3_600_000,
      }),
    },
    async ({ base }) => {
      const res = await post(base, "/v1/write/pr_close", {
        headers: { "content-type": "application/json", "x-mmw-feishu-token": "fs" },
        body: JSON.stringify({ pr_number: 11 }),
      });
      eq(res.status, 412, "pr_close without confirmation_id returns HTTP 412 under strongConfirmMode=all");
      eq((await res.json()).error, "confirmation-required", "412 carries confirmation-required code");
    }
  );
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
