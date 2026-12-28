import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  BrokerServerConfirmPort,
  MmwRuntime,
  RepoRegistry,
  computeConfirmParamsHash,
} from "../dist/index.js";
import { computeConfirmParamsHash as brokerComputeHash, BrokerCore } from "../../../mmw-tools-broker/core.mjs";
import { createBrokerServer } from "../../../mmw-tools-broker/server.mjs";
import {
  CookieJar,
  createFixture as createAuthFixture,
  loginBrowser,
  loginPlugin,
  request as authRequest,
  startServer as startAuthServer,
} from "../../../mmw-tools-auth/tests/harness.mjs";

function makeManagedDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "mmw-strong-confirm-"));
  mkdirSync(path.join(dir, ".git"), { recursive: true });
  writeFileSync(path.join(dir, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/mmw-devs/ffxiv-race-ops.git\n', "utf8");
  writeFileSync(path.join(dir, ".dsh-mmw-tools.yaml"), "version: 1\nbranchPrefix: content/\nallowlistPaths:\n  - public/data.json\n", "utf8");
  return dir;
}

test("computeConfirmParamsHash matches mmw-tools-broker identically", () => {
  const cases = [
    ["race-ops.pr_merge", { pr_number: 11, merge_method: "squash", commit_title: "title" }],
    ["race-ops.pr_merge", { prNumber: 11 }],
    ["race-ops.pr_close", { pr_number: 42 }],
    ["race-ops.pr_review", { pr_number: 9, verdict: "approve", message: "LGTM" }],
  ];
  for (const [op, params] of cases) {
    assert.equal(computeConfirmParamsHash(op, params), brokerComputeHash(op, params), op);
  }
});

test("BrokerServerConfirmPort hybrid flow: timeout returns URL, approval lets retry pass, deny returns denied", async () => {
  let state = "pending";
  let creates = 0;
  const opened = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/v1/confirmations") && init?.method === "POST") {
      creates += 1;
      return new Response(
        JSON.stringify({
          confirmationId: "conf_abc_1234567890",
          confirmUrl: "https://auth.example/confirm/conf_abc_1234567890",
          status: "pending",
          expiresAt: Date.now() + 60_000,
        }),
        { status: 201, headers: { "content-type": "application/json" } }
      );
    }
    if (u.includes("/v1/confirmations/conf_abc_1234567890")) {
      return new Response(
        JSON.stringify({ status: state }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response("{}", { status: 404 });
  };

  const port = new BrokerServerConfirmPort({
    authServiceUrl: "https://auth.example",
    getToken: async () => "ptok",
    onOpenUrl: (url) => {
      opened.push(url);
      return true;
    },
    syncWaitMs: 30,
    pollIntervalMs: 10,
    fetchImpl,
  });

  const req = {
    runId: "r1",
    sessionId: "s1",
    operationId: "race-ops.pr_merge",
    operationName: "pr_merge",
    repo: "mmw-devs/ffxiv-race-ops",
    workspaceRoot: "/tmp/ws",
    reason: "merge",
    arguments: { pr_number: 11, merge_method: "squash" },
  };

  const first = await port.confirm(req);
  assert.equal(first.status, "required");
  assert.equal(first.url, "https://auth.example/confirm/conf_abc_1234567890");
  assert.equal(creates, 1);
  assert.equal(opened.length, 1);

  state = "approved";
  const second = await port.confirm(req);
  assert.equal(second.status, "approved");
  assert.equal(second.confirmationId, "conf_abc_1234567890");
  assert.equal(creates, 1, "retry reuses pending confirmation challenge");

  state = "denied";
  const third = await port.confirm(req);
  assert.equal(third.status, "denied");
});

test("E2E: MmwRuntime + BrokerServerConfirmPort against real auth-core and broker (strongConfirmMode=all)", async () => {
  const brokerSecret = "e2e-shared-secret";
  const authFixture = createAuthFixture({ adminOpenId: "ou_admin", brokerSharedSecret: brokerSecret });
  authFixture.nowRef.value = Date.now();
  const authServer = await startAuthServer(authFixture);
  const wsDir = makeManagedDir();
  const stateDir = mkdtempSync(path.join(tmpdir(), "mmw-strong-state-"));
  const writeAuthFile = path.join(stateDir, "write-auth.json");
  let brokerServer;

  try {
    // Set up repo & operator grant in auth-core
    authFixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_admin", name: "Admin" };
    const admin = await loginBrowser(authFixture, authServer);
    await authRequest(admin.jar, `${authServer.origin}/api/admin/repos`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        origin: authServer.origin,
        "x-csrf-token": admin.me.csrf,
      },
      body: JSON.stringify({
        owner: "mmw-devs",
        name: "ffxiv-race-ops",
        baseBranch: "main",
        branchPrefix: "content/",
        allowlistPaths: ["public/data.json"],
        denylistPaths: [],
        enabled: true,
      }),
    });

    authFixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_op", name: "Operator" };
    const opBrowser = await loginBrowser(authFixture, authServer);
    const opPlugin = await loginPlugin(authFixture, authServer);
    const pluginToken = opPlugin.poll.token ?? opPlugin.poll.pluginToken;
    const members = await (await authRequest(admin.jar, `${authServer.origin}/api/admin/members`)).json();
    const opMember = members.find((m) => m.name === "Operator");
    await authRequest(admin.jar, `${authServer.origin}/api/admin/members/${opMember.id}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        origin: authServer.origin,
        "x-csrf-token": admin.me.csrf,
      },
      body: JSON.stringify({
        version: opMember.version,
        roles: ["operator"],
        enabled: true,
        grants: [{ repo: "mmw-devs/ffxiv-race-ops", roles: ["operator"] }],
      }),
    });

    writeFileSync(writeAuthFile, JSON.stringify({ kind: "feishu", token: pluginToken }), "utf8");

    // Start real broker pointing at real authServer with strongConfirmMode=all
    let mergeCalls = 0;
    const brokerCore = new BrokerCore({
      appId: 123,
      privateKeyPem: "unused",
      installationId: 456,
      clientId: "cid",
      clientSecret: "csec",
      publicUrl: "https://broker.example",
      owner: "mmw-devs",
      repo: "ffxiv-race-ops",
      authUrl: authServer.origin,
      authSharedSecret: brokerSecret,
      strongConfirmMode: "all",
      writeEnabled: true,
      allowlistPaths: ["public/data.json"],
      denylistPaths: [],
      baseBranch: "main",
      branchPrefix: "content/",
      mintInstallationToken: async () => ({
        token: "ghs_write",
        expiresAt: Date.now() + 3_600_000,
      }),
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.startsWith(authServer.origin)) return fetch(url, init);
        const p = new URL(u).pathname;
        if (p.endsWith("/pulls/11") && (!init?.method || init.method === "GET")) {
          return new Response(
            JSON.stringify({
              number: 11,
              state: "open",
              draft: false,
              mergeable_state: "clean",
              head: { ref: "content/e2e", sha: "a".repeat(40) },
              base: { ref: "main" },
              html_url: "https://github.com/mmw-devs/ffxiv-race-ops/pull/11",
              body: "E2E PR",
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        if (p.includes("/contents/contract/operations.json")) {
          return new Response("{}", { status: 404 });
        }
        if (p.endsWith("/pulls/11/merge") && init?.method === "PUT") {
          mergeCalls += 1;
          return new Response(
            JSON.stringify({ merged: true, sha: "m".repeat(40) }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response("{}", { status: 404 });
      },
    });
    brokerServer = createBrokerServer(brokerCore);
    await new Promise((resolve, reject) => {
      brokerServer.once("error", reject);
      brokerServer.listen(0, "127.0.0.1", resolve);
    });
    const brokerBase = `http://127.0.0.1:${brokerServer.address().port}`;

    // (a) Local attacker calling broker directly with plugin token cannot merge without strong confirmation
    const approvalRes = await fetch(`${brokerBase}/v1/write/pr_merge/approval`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mmw-feishu-token": pluginToken },
      body: JSON.stringify({ pr_number: 11, merge_method: "squash", repo: "mmw-devs/ffxiv-race-ops" }),
    });
    assert.equal(approvalRes.status, 200);
    const approval = await approvalRes.json();
    const directMerge = await fetch(`${brokerBase}/v1/write/pr_merge`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mmw-feishu-token": pluginToken },
      body: JSON.stringify({
        approval_id: approval.approval_id,
        pr_number: 11,
        head_sha: approval.head_sha,
        merge_method: "squash",
        repo: "mmw-devs/ffxiv-race-ops",
      }),
    });
    assert.equal(directMerge.status, 412);
    assert.equal((await directMerge.json()).error, "confirmation-required");
    assert.equal(mergeCalls, 0);

    // Wire MmwRuntime with BrokerServerConfirmPort
    const repos = new RepoRegistry(
      [
        {
          key: "mmw-devs/ffxiv-race-ops",
          owner: "mmw-devs",
          name: "ffxiv-race-ops",
          baseBranch: "main",
          branchPrefix: "content/",
          allowlistPaths: ["public/data.json"],
          denylistPaths: [],
          workingDir: wsDir,
          tokenFile: path.join(stateDir, "install.json"),
          repoUrl: "https://github.com/mmw-devs/ffxiv-race-ops.git",
          preflight: { cmd: "", timeoutSeconds: 60 },
          bootstrap: { cmd: "", whenMissing: "", timeoutSeconds: 60 },
        },
      ],
      "mmw-devs/ffxiv-race-ops"
    );
    repos.select("s1", "mmw-devs/ffxiv-race-ops");

    const confirmPort = new BrokerServerConfirmPort({
      authServiceUrl: authServer.origin,
      getToken: async () => pluginToken,
      syncWaitMs: 0,
    });

    const runtime = new MmwRuntime({
      workspace: { getWorkingDirectory: () => wsDir },
      confirmation: confirmPort,
      feishu: {
        routes: async () => ({
          contractVersion: 2,
          catalogRevision: "sha256:test",
          policyRevision: 1,
          ttlSeconds: 60,
          repo: "mmw-devs/ffxiv-race-ops",
          allowed: ["race-ops"],
          allowedOperations: ["race-ops.pr_merge"],
          denied: [],
        }),
        repos: async () => ({ defaultRepo: "mmw-devs/ffxiv-race-ops", policyRevision: 1, repos: [] }),
        credential: async () => pluginToken,
      },
      repos,
      authFor: () => {
        throw new Error("not used");
      },
      brokerUrl: brokerBase,
      writeAuthFile,
      feishuEnabled: true,
      workspaceGuardEnabled: true,
      requireBrokerWrites: true,
    });

    // First execute returns mmw_confirmation_required with confirmUrl & ticketId
    let confirmErr;
    await assert.rejects(
      () =>
        runtime.execute({
          sessionId: "s1",
          toolName: "pr_merge",
          args: { pr_number: 11, merge_method: "squash" },
        }),
      (err) => {
        confirmErr = err;
        return err?.code === "mmw_confirmation_required";
      }
    );
    const confirmationId = confirmErr.details.ticketId;
    assert.ok(confirmErr.details.url.includes(`/confirm/${confirmationId}`));

    // (b) Plugin token cannot self-approve via browser endpoint
    const selfApprove = await authRequest(
      new CookieJar(),
      `${authServer.origin}/api/confirmations/${confirmationId}/decision`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${pluginToken}`,
          origin: authServer.origin,
        },
        body: JSON.stringify({ decision: "approve" }),
      }
    );
    assert.equal(selfApprove.status, 401);

    // (c) Human browser session approves -> retry succeeds and consumes confirmation
    const humanApprove = await authRequest(
      opBrowser.jar,
      `${authServer.origin}/api/confirmations/${confirmationId}/decision`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: authServer.origin,
          "x-csrf-token": opBrowser.me.csrf,
        },
        body: JSON.stringify({ decision: "approve" }),
      }
    );
    assert.equal(humanApprove.status, 200);

    const executed = await runtime.execute({
      sessionId: "s1",
      toolName: "pr_merge",
      args: { pr_number: 11, merge_method: "squash" },
    });
    assert.equal(executed.data.merged, true);
    assert.equal(mergeCalls, 1);

    // Replay of the consumed confirmation fails closed at auth-core/broker
    const replayRes = await fetch(`${brokerBase}/v1/write/pr_merge`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mmw-feishu-token": pluginToken },
      body: JSON.stringify({
        approval_id: approval.approval_id,
        confirmation_id: confirmationId,
        pr_number: 11,
        head_sha: approval.head_sha,
        merge_method: "squash",
        repo: "mmw-devs/ffxiv-race-ops",
      }),
    });
    assert.ok(replayRes.status === 409 || replayRes.status === 403);
    assert.equal(mergeCalls, 1, "replay must not reach GitHub merge again");
  } finally {
    if (brokerServer) await new Promise((resolve) => brokerServer.close(resolve));
    await authServer.close();
    authFixture.cleanup();
    rmSync(wsDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});
