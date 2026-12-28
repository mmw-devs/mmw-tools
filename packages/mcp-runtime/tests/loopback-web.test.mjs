import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { test } from "node:test";

import { LoopbackWebService } from "../dist/index.js";

function makeFakeFeishu() {
  let signedIn = false;
  let pollStep = 0;
  return {
    authServiceUrl: "https://auth.example.test",
    async view() {
      return signedIn
        ? {
            signedIn: true,
            authServiceUrl: "https://auth.example.test",
            member: { id: "u1", name: "测试员", roles: ["editor"], isAdmin: false },
            roles: ["editor"],
            expiresAt: Date.now() + 60_000,
            secondsRemaining: 60,
            tokenMasked: "tok…1234",
          }
        : {
            signedIn: false,
            authServiceUrl: "https://auth.example.test",
            roles: [],
            expiresAt: 0,
            secondsRemaining: 0,
            tokenMasked: "",
          };
    },
    async begin() {
      pollStep = 0;
      return {
        loginId: "l1",
        pollSecret: "ps1",
        loginUrl: "https://auth.example.test/login/l1",
        expiresAt: Date.now() + 60_000,
      };
    },
    async poll() {
      pollStep += 1;
      if (pollStep === 1) return { status: "pending" };
      signedIn = true;
      return {
        status: "authorized",
        member: { id: "u1", name: "测试员", roles: ["editor"], isAdmin: false },
        roles: ["editor"],
      };
    },
    async logout() {
      signedIn = false;
    },
  };
}

function rawHttp({ port, path, method = "GET", headers = {}, body = "" }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          })
        );
      }
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

test("LoopbackWebService enforces host, origin, CSRF, method, content-type, and body-size guards", async () => {
  const web = await LoopbackWebService.start({
    feishu: makeFakeFeishu(),
    workspaceLabel: "/tmp/ws",
  });
  try {
    // 1. Bad Host header -> 403
    const badHost = await rawHttp({
      port: web.port,
      path: "/",
      headers: { host: "evil.example:9999" },
    });
    assert.equal(badHost.status, 403);

    // 2. Cross-site Sec-Fetch-Site -> 403
    const crossSite = await rawHttp({
      port: web.port,
      path: "/",
      headers: { host: `127.0.0.1:${web.port}`, "sec-fetch-site": "cross-site" },
    });
    assert.equal(crossSite.status, 403);

    // 3. Cross-origin Origin header -> 403
    const badOrigin = await rawHttp({
      port: web.port,
      path: "/api/feishu/status",
      headers: {
        host: `127.0.0.1:${web.port}`,
        origin: "https://evil.example",
        "x-mmw-csrf": web.csrfToken,
      },
    });
    assert.equal(badOrigin.status, 403);

    // 4. Missing/wrong CSRF -> 403
    const badCsrf = await rawHttp({
      port: web.port,
      path: "/api/feishu/status",
      headers: { host: `127.0.0.1:${web.port}`, "x-mmw-csrf": "wrong" },
    });
    assert.equal(badCsrf.status, 403);

    // 5. Wrong HTTP method -> 405
    const badMethod = await rawHttp({
      port: web.port,
      path: "/api/feishu/status",
      method: "POST",
      headers: {
        host: `127.0.0.1:${web.port}`,
        origin: web.origin,
        "x-mmw-csrf": web.csrfToken,
        "content-type": "application/json",
      },
      body: "{}",
    });
    assert.equal(badMethod.status, 405);

    // 6. Non-JSON POST -> 415
    const badCt = await rawHttp({
      port: web.port,
      path: "/api/feishu/login/start",
      method: "POST",
      headers: {
        host: `127.0.0.1:${web.port}`,
        origin: web.origin,
        "x-mmw-csrf": web.csrfToken,
        "content-type": "text/plain",
      },
      body: "{}",
    });
    assert.equal(badCt.status, 415);

    // 7. Oversized body (> 8 KiB) -> 413
    const tooBig = await rawHttp({
      port: web.port,
      path: "/api/feishu/login/start",
      method: "POST",
      headers: {
        host: `127.0.0.1:${web.port}`,
        origin: web.origin,
        "x-mmw-csrf": web.csrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ pad: "a".repeat(9000) }),
    });
    assert.equal(tooBig.status, 413);
  } finally {
    await web.close();
  }
});

test("LoopbackWebService serves Feishu login routes with nonce CSP and never leaks tokens", async () => {
  let signInChanges = 0;
  const web = await LoopbackWebService.start({
    feishu: makeFakeFeishu(),
    workspaceLabel: "/tmp/ws",
    onSignInChange: () => {
      signInChanges += 1;
    },
  });
  try {
    const page = await rawHttp({
      port: web.port,
      path: "/",
      headers: { host: `127.0.0.1:${web.port}` },
    });
    assert.equal(page.status, 200);
    assert.match(page.headers["content-security-policy"], /script-src 'nonce-/);
    assert.equal(page.headers["cache-control"], "no-store");
    assert.match(page.text, /MMW Tools 飞书授权/);

    const commonGet = { host: `127.0.0.1:${web.port}`, "x-mmw-csrf": web.csrfToken };
    const commonPost = {
      host: `127.0.0.1:${web.port}`,
      origin: web.origin,
      "x-mmw-csrf": web.csrfToken,
      "content-type": "application/json",
    };

    const st0 = await rawHttp({ port: web.port, path: "/api/feishu/status", headers: commonGet });
    assert.equal(st0.status, 200);
    assert.equal(JSON.parse(st0.text).signedIn, false);

    const start = await rawHttp({
      port: web.port,
      path: "/api/feishu/login/start",
      method: "POST",
      headers: commonPost,
      body: "{}",
    });
    assert.equal(start.status, 200);
    assert.equal(JSON.parse(start.text).ok, true);

    const p1 = await rawHttp({
      port: web.port,
      path: "/api/feishu/login/poll",
      method: "POST",
      headers: commonPost,
      body: "{}",
    });
    assert.equal(JSON.parse(p1.text).status, "pending");

    const p2 = await rawHttp({
      port: web.port,
      path: "/api/feishu/login/poll",
      method: "POST",
      headers: commonPost,
      body: "{}",
    });
    assert.equal(JSON.parse(p2.text).status, "authorized");
    assert.equal(signInChanges, 1);

    const st1 = await rawHttp({ port: web.port, path: "/api/feishu/status", headers: commonGet });
    const st1Body = JSON.parse(st1.text);
    assert.equal(st1Body.signedIn, true);
    assert.equal(st1Body.tokenMasked, undefined);

    const logout = await rawHttp({
      port: web.port,
      path: "/api/feishu/logout",
      method: "POST",
      headers: commonPost,
      body: "{}",
    });
    assert.equal(logout.status, 200);
    assert.equal(signInChanges, 2);
  } finally {
    await web.close();
  }
});

test("LoopbackWebService serves one-time confirmation tickets and prevents replay", async () => {
  const web = await LoopbackWebService.start({
    feishu: makeFakeFeishu(),
    workspaceLabel: "/tmp/ws",
  });
  try {
    const { ticket } = web.createOrReusePendingTicket("fp_1", {
      runId: "run_1",
      sessionId: "s1",
      operationId: "race-ops.pr_merge",
      operationName: "pr_merge",
      repo: "mmw-devs/ffxiv-race-ops",
      workspaceRoot: "/tmp/ws",
      reason: "确认合并 PR #12",
      arguments: { pr_number: 12 },
    });

    const page = await rawHttp({
      port: web.port,
      path: `/confirm/${ticket.ticketId}`,
      headers: { host: `127.0.0.1:${web.port}` },
    });
    assert.equal(page.status, 200);
    assert.match(page.text, /pr_merge/);

    const postHeaders = {
      host: `127.0.0.1:${web.port}`,
      origin: web.origin,
      "x-mmw-csrf": web.csrfToken,
      "content-type": "application/json",
    };

    const approve = await rawHttp({
      port: web.port,
      path: `/api/confirm/${ticket.ticketId}/decide`,
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify({ decision: "approve" }),
    });
    assert.equal(approve.status, 200);
    assert.equal(JSON.parse(approve.text).status, "approved");

    // Replaying decide on an already-decided ticket returns 409.
    const replay = await rawHttp({
      port: web.port,
      path: `/api/confirm/${ticket.ticketId}/decide`,
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify({ decision: "deny" }),
    });
    assert.equal(replay.status, 409);

    // Unknown ticket returns 404.
    const missing = await rawHttp({
      port: web.port,
      path: `/confirm/${"0".repeat(48)}`,
      headers: { host: `127.0.0.1:${web.port}` },
    });
    assert.equal(missing.status, 404);
  } finally {
    await web.close();
  }
});
