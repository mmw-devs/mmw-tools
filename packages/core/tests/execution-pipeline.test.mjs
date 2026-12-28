import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  MmwRefusedError,
  MmwRuntime,
  RepoRegistry,
  createAuditLogger,
} from "../dist/index.js";

function makeManagedWorkspace(repoKey = "mmw-devs/ffxiv-race-ops") {
  const dir = mkdtempSync(path.join(tmpdir(), "mmw-pipeline-"));
  const gitDir = path.join(dir, ".git");
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(
    path.join(gitDir, "config"),
    `[remote "origin"]\n\turl = https://github.com/${repoKey}.git\n`,
    "utf8"
  );
  writeFileSync(path.join(dir, ".dsh-mmw-tools.yaml"), "version: 1\n", "utf8");
  return dir;
}

function makeRegistry(workingDir) {
  return new RepoRegistry(
    [
      {
        key: "mmw-devs/ffxiv-race-ops",
        owner: "mmw-devs",
        name: "ffxiv-race-ops",
        baseBranch: "main",
        branchPrefix: "content/",
        allowlistPaths: ["public/data.json"],
        denylistPaths: ["AGENTS.md"],
        workingDir,
        tokenFile: path.join(workingDir, ".token.json"),
        repoUrl: "https://github.com/mmw-devs/ffxiv-race-ops.git",
        preflight: { cmd: "", timeoutSeconds: 60 },
        bootstrap: { cmd: "", whenMissing: "", timeoutSeconds: 60 },
      },
    ],
    "mmw-devs/ffxiv-race-ops"
  );
}

function makeFeishu(ops = ["race-ops.select_repo", "race-ops.repo_read", "race-ops.pr_merge"]) {
  let currentOps = [...ops];
  let routesCalls = 0;
  return {
    setOps(next) {
      currentOps = [...next];
    },
    get routesCalls() {
      return routesCalls;
    },
    async repos() {
      return {
        defaultRepo: "mmw-devs/ffxiv-race-ops",
        policyRevision: 1,
        repos: [
          {
            key: "mmw-devs/ffxiv-race-ops",
            owner: "mmw-devs",
            name: "ffxiv-race-ops",
            baseBranch: "main",
            branchPrefix: "content/",
            allowlistPaths: ["public/data.json"],
            denylistPaths: ["AGENTS.md"],
          },
        ],
      };
    },
    async routes() {
      routesCalls += 1;
      return {
        contractVersion: 2,
        catalogRevision: "sha256:test",
        policyRevision: routesCalls,
        ttlSeconds: 60,
        repo: "mmw-devs/ffxiv-race-ops",
        allowed: ["race-ops", "mmw-tools-status"],
        allowedOperations: [...currentOps],
        denied: [],
      };
    },
  };
}

function makeAuthFor() {
  return () => ({
    async resolvedStatus() {
      return "authorized";
    },
    async view() {
      return {
        configured: true,
        mode: "feishu",
        login: "tester",
        scope: "broker",
        accessTokenMasked: "tok…1234",
        accessTokenExpiresAt: 0,
        tokenUpdatedAt: "",
      };
    },
    async repoAccess() {
      return { state: "ready", reason: "" };
    },
    async ensureInstallationToken() {
      return "ghs_test_token";
    },
    async repoPolicy() {
      return {
        rules: {
          branchPrefix: "content/",
          allowlistPaths: ["public/data.json"],
          denylistPaths: ["AGENTS.md"],
          preflight: { cmd: "", timeoutSeconds: 60 },
          bootstrap: { cmd: "", whenMissing: "", timeoutSeconds: 60 },
          prDefaultDraft: true,
        },
      };
    },
  });
}

test("workspace guard runs before policy and allows status/select_repo", async () => {
  const unmanaged = mkdtempSync(path.join(tmpdir(), "mmw-unmanaged-"));
  const otherRegistered = mkdtempSync(path.join(tmpdir(), "mmw-bootstrap-"));
  const feishu = makeFeishu();
  const runtime = new MmwRuntime({
    workspace: { getWorkingDirectory: () => unmanaged },
    feishu,
    repos: makeRegistry(otherRegistered),
    authFor: makeAuthFor(),
    brokerUrl: "https://broker.example.test",
    writeAuthFile: path.join(unmanaged, "write-auth.json"),
    repoCacheFile: path.join(unmanaged, "repos.json"),
  });
  try {
    const status = await runtime.execute({ sessionId: "s1", toolName: "mmw_tools_status" });
    assert.equal(status.data.workspace.mode, "unmanaged");
    assert.equal(feishu.routesCalls, 0);

    await assert.rejects(
      () => runtime.execute({ sessionId: "s1", toolName: "repo_read", args: { path: "a.txt" } }),
      (err) => err instanceof MmwRefusedError && err.code === "mmw_route_denied"
    );
    assert.equal(feishu.routesCalls, 0, "policy must not be queried for unmanaged workspace");
  } finally {
    rmSync(unmanaged, { recursive: true, force: true });
    rmSync(otherRegistered, { recursive: true, force: true });
  }
});

test("bootstrap workspace allows repo_clone but denies repo_read", async () => {
  const bootstrapDir = mkdtempSync(path.join(tmpdir(), "mmw-bootstrap-"));
  const feishu = makeFeishu(["race-ops.select_repo", "race-ops.repo_clone", "race-ops.repo_read"]);
  let cloned = 0;
  const runtime = new MmwRuntime({
    workspace: { getWorkingDirectory: () => bootstrapDir },
    feishu,
    repos: makeRegistry(bootstrapDir),
    authFor: makeAuthFor(),
    brokerUrl: "https://broker.example.test",
    writeAuthFile: path.join(bootstrapDir, "write-auth.json"),
    repoCacheFile: path.join(bootstrapDir, "repos.json"),
    executors: {
      "race-ops.repo_clone": async () => {
        cloned += 1;
        return { cloned_to: bootstrapDir, branch: "main" };
      },
    },
  });
  try {
    const status = await runtime.execute({ sessionId: "s1", toolName: "mmw_tools_status" });
    assert.equal(status.data.workspace.mode, "bootstrap");

    await runtime.execute({
      sessionId: "s1",
      toolName: "select_repo",
      args: { repo: "mmw-devs/ffxiv-race-ops" },
    });
    await assert.rejects(
      () => runtime.execute({ sessionId: "s1", toolName: "repo_read", args: { path: "a.txt" } }),
      (err) => err instanceof MmwRefusedError && err.code === "mmw_route_denied"
    );
    const res = await runtime.execute({ sessionId: "s1", toolName: "repo_clone", args: {} });
    assert.equal(cloned, 1);
    assert.equal(res.data.cloned_to, bootstrapDir);
  } finally {
    rmSync(bootstrapDir, { recursive: true, force: true });
  }
});

test("confirmation gate fails closed when ConfirmationPort is absent, denied, or required", async () => {
  const dir = makeManagedWorkspace();
  let executed = 0;
  try {
    const baseOpts = () => ({
      workspace: { getWorkingDirectory: () => dir },
      feishu: makeFeishu(),
      repos: makeRegistry(dir),
      authFor: makeAuthFor(),
      brokerUrl: "https://broker.example.test",
      writeAuthFile: path.join(dir, "write-auth.json"),
      repoCacheFile: path.join(dir, "repos.json"),
      executors: {
        "race-ops.pr_merge": async () => {
          executed += 1;
          return { merged: true };
        },
      },
    });

    // 1. Missing ConfirmationPort -> mmw_confirmation_required
    const noConfirm = new MmwRuntime(baseOpts());
    await noConfirm.execute({
      sessionId: "s1",
      toolName: "select_repo",
      args: { repo: "mmw-devs/ffxiv-race-ops" },
    });
    await assert.rejects(
      () => noConfirm.execute({ sessionId: "s1", toolName: "pr_merge", args: { pr_number: 12 } }),
      (err) => err instanceof MmwRefusedError && err.code === "mmw_confirmation_required"
    );
    assert.equal(executed, 0);

    // 2. Denied -> mmw_confirmation_denied
    const denied = new MmwRuntime({
      ...baseOpts(),
      confirmation: { async confirm() { return { status: "denied", reason: "取消合并" }; } },
    });
    await denied.execute({
      sessionId: "s1",
      toolName: "select_repo",
      args: { repo: "mmw-devs/ffxiv-race-ops" },
    });
    await assert.rejects(
      () => denied.execute({ sessionId: "s1", toolName: "pr_merge", args: { pr_number: 12 } }),
      (err) => err instanceof MmwRefusedError && err.code === "mmw_confirmation_denied"
    );
    assert.equal(executed, 0);

    // 3. Pending / async confirmation link -> mmw_confirmation_required with url detail
    const required = new MmwRuntime({
      ...baseOpts(),
      confirmation: {
        async confirm() {
          return {
            status: "required",
            reason: "请在浏览器确认",
            url: "http://127.0.0.1:12345/confirm/abc",
            ticketId: "tkt_1",
          };
        },
      },
    });
    await required.execute({
      sessionId: "s1",
      toolName: "select_repo",
      args: { repo: "mmw-devs/ffxiv-race-ops" },
    });
    await assert.rejects(
      () => required.execute({ sessionId: "s1", toolName: "pr_merge", args: { pr_number: 12 } }),
      (err) =>
        err instanceof MmwRefusedError &&
        err.code === "mmw_confirmation_required" &&
        err.details?.url === "http://127.0.0.1:12345/confirm/abc" &&
        err.details?.ticketId === "tkt_1"
    );
    assert.equal(executed, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("post-confirm recheck blocks execution if role is revoked during confirmation", async () => {
  const dir = makeManagedWorkspace();
  const auditFile = path.join(dir, "audit.jsonl");
  const feishu = makeFeishu();
  let executed = 0;

  try {
    const runtime = new MmwRuntime({
      workspace: { getWorkingDirectory: () => dir },
      feishu,
      repos: makeRegistry(dir),
      authFor: makeAuthFor(),
      brokerUrl: "https://broker.example.test",
      writeAuthFile: path.join(dir, "write-auth.json"),
      repoCacheFile: path.join(dir, "repos.json"),
      audit: createAuditLogger({ file: auditFile, maxBytes: 1024 * 1024, warn: () => {} }),
      confirmation: {
        async confirm() {
          // Revoke pr_merge while operator is confirming.
          feishu.setOps(["race-ops.select_repo", "race-ops.repo_read"]);
          return { status: "approved" };
        },
      },
      executors: {
        "race-ops.pr_merge": async () => {
          executed += 1;
          return { merged: true };
        },
      },
    });

    await runtime.execute({
      sessionId: "s1",
      toolName: "select_repo",
      args: { repo: "mmw-devs/ffxiv-race-ops" },
    });
    await assert.rejects(
      () => runtime.execute({ sessionId: "s1", toolName: "pr_merge", args: { pr_number: 7 } }),
      (err) => err instanceof MmwRefusedError && err.code === "mmw_route_denied"
    );
    assert.equal(executed, 0);

    const auditLines = readFileSync(auditFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(auditLines.some((e) => e.kind === "confirmation_decision" && e.decision === "approved"));
    assert.ok(auditLines.some((e) => e.kind === "gate_decision" && e.stage === "post_confirm_policy"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("approved confirmation + valid recheck executes tool and records audit", async () => {
  const dir = makeManagedWorkspace();
  const auditFile = path.join(dir, "audit.jsonl");
  const feishu = makeFeishu();
  let executed = 0;

  try {
    const runtime = new MmwRuntime({
      workspace: { getWorkingDirectory: () => dir },
      feishu,
      repos: makeRegistry(dir),
      authFor: makeAuthFor(),
      brokerUrl: "https://broker.example.test",
      writeAuthFile: path.join(dir, "write-auth.json"),
      repoCacheFile: path.join(dir, "repos.json"),
      audit: createAuditLogger({ file: auditFile, maxBytes: 1024 * 1024, warn: () => {} }),
      confirmation: {
        async confirm(req) {
          assert.equal(req.operationId, "race-ops.pr_merge");
          assert.equal(req.repo, "mmw-devs/ffxiv-race-ops");
          return { status: "approved" };
        },
      },
      executors: {
        "race-ops.pr_merge": async () => {
          executed += 1;
          return { merged: true, number: 9 };
        },
      },
    });

    await runtime.execute({
      sessionId: "s1",
      toolName: "select_repo",
      args: { repo: "mmw-devs/ffxiv-race-ops" },
    });
    const result = await runtime.execute({
      sessionId: "s1",
      toolName: "mcp__mmw-tools__pr_merge",
      args: { pr_number: 9 },
    });
    assert.equal(executed, 1);
    assert.deepEqual(result.data, { merged: true, number: 9 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
