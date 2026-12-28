import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { runCli } from "../dist/index.js";

test("CLI login -> status -> logout works end-to-end against mock auth server", async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "mmw-cli-"));
  let polls = 0;
  let loggedOut = false;

  const authServer = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("content-type", "application/json");
    if (req.method === "POST" && url.pathname === "/v1/login/start") {
      res.end(
        JSON.stringify({
          loginId: "login_1",
          pollSecret: "secret_1",
          loginUrl: "https://auth.example.test/feishu/login_1",
          expiresAt: Date.now() + 60_000,
        })
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/login/login_1") {
      polls += 1;
      if (polls === 1) {
        res.end(JSON.stringify({ status: "pending" }));
      } else {
        res.end(
          JSON.stringify({
            status: "authorized",
            pluginToken: "ptok_secret_value_should_never_print",
            expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
            member: { id: "m1", name: "Alice", roles: ["editor"], isAdmin: false },
            roles: ["editor"],
          })
        );
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/session/logout") {
      loggedOut = true;
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise((resolve) => authServer.listen(0, "127.0.0.1", resolve));
  const { port } = authServer.address();
  const authUrl = `http://127.0.0.1:${port}`;

  try {
    const loginOut = [];
    const loginErr = [];
    const loginCode = await runCli(
      ["login", "--auth-url", authUrl, "--data-dir", dataDir, "--no-browser"],
      {
        stdout: (t) => loginOut.push(t),
        stderr: (t) => loginErr.push(t),
        pollIntervalMs: 10,
      }
    );
    assert.equal(loginCode, 0);
    assert.equal(loginErr.length, 0);
    const combinedLogin = loginOut.join("\n");
    assert.match(combinedLogin, /登录成功：Alice/);
    assert.doesNotMatch(combinedLogin, /ptok_secret_value_should_never_print/);
    assert.ok(existsSync(path.join(dataDir, "dsh-mmw-tools-feishu.json")));

    const statusOut = [];
    const statusCode = await runCli(
      ["status", "--auth-url", authUrl, "--data-dir", dataDir, "--workspace", dataDir, "--json"],
      { stdout: (t) => statusOut.push(t) }
    );
    assert.equal(statusCode, 0);
    const statusPayload = JSON.parse(statusOut.join("\n"));
    assert.equal(statusPayload.auth.signedIn, true);
    assert.equal(statusPayload.auth.member.name, "Alice");
    assert.deepEqual(statusPayload.auth.roles, ["editor"]);

    const logoutOut = [];
    const logoutCode = await runCli(
      ["logout", "--auth-url", authUrl, "--data-dir", dataDir],
      { stdout: (t) => logoutOut.push(t) }
    );
    assert.equal(logoutCode, 0);
    assert.equal(loggedOut, true);
    assert.equal(existsSync(path.join(dataDir, "dsh-mmw-tools-feishu.json")), false);

    const statusOut2 = [];
    const statusCode2 = await runCli(
      ["status", "--auth-url", authUrl, "--data-dir", dataDir, "--workspace", dataDir, "--json"],
      { stdout: (t) => statusOut2.push(t) }
    );
    assert.equal(statusCode2, 0);
    assert.equal(JSON.parse(statusOut2.join("\n")).auth.signedIn, false);
  } finally {
    await new Promise((resolve) => authServer.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  }
});
