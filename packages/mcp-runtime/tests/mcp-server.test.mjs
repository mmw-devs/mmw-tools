import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { MmwRuntime, RepoRegistry } from "@mmw-devs/mmw-tools-core";

import {
  LoopbackWebConfirmPort,
  LoopbackWebService,
  McpWorkspacePort,
  createMmwMcpServer,
} from "../dist/index.js";

function makeManagedWorkspace(repoKey = "mmw-devs/ffxiv-race-ops") {
  const dir = mkdtempSync(path.join(tmpdir(), "mmw-mcp-rt-"));
  const gitDir = path.join(dir, ".git");
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(
    path.join(gitDir, "config"),
    `[remote "origin"]\n\turl = https://github.com/${repoKey}.git\n`,
    "utf8"
  );
  writeFileSync(path.join(dir, ".dsh-mmw-tools.yaml"), "version: 1\n", "utf8");
  writeFileSync(path.join(dir, "sample.txt"), "hello world\n", "utf8");
  return dir;
}

function makeFakeFeishu(ops = ["race-ops.select_repo", "race-ops.repo_read", "race-ops.pr_merge"]) {
  return {
    authServiceUrl: "https://auth.example.test",
    async view() {
      return {
        signedIn: true,
        authServiceUrl: "https://auth.example.test",
        member: { id: "u1", name: "tester", roles: ["operator"], isAdmin: false },
        roles: ["operator"],
        expiresAt: Date.now() + 60_000,
        secondsRemaining: 60,
        tokenMasked: "tok…1234",
      };
    },
    async begin() { throw new Error("unused"); },
    async poll() { throw new Error("unused"); },
    async logout() {},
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
      return {
        contractVersion: 2,
        catalogRevision: "sha256:test",
        policyRevision: 1,
        ttlSeconds: 60,
        repo: "mmw-devs/ffxiv-race-ops",
        allowed: ["race-ops", "mmw-tools-status"],
        allowedOperations: [...ops],
        denied: [],
      };
    },
  };
}

function makeAuthFor() {
  return () => ({
    async resolvedStatus() { return "authorized"; },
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
    async repoAccess() { return { state: "ready", reason: "" }; },
    async ensureInstallationToken() { return "ghs_test"; },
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

test("single-process MCP server lists tools with annotations, validates inputs, reads roots, and enforces confirmation", async () => {
  const dir = makeManagedWorkspace();
  const feishu = makeFakeFeishu();
  const web = await LoopbackWebService.start({ feishu, workspaceLabel: dir });
  const workspacePort = new McpWorkspacePort();
  const repos = new RepoRegistry(
    [
      {
        key: "mmw-devs/ffxiv-race-ops",
        owner: "mmw-devs",
        name: "ffxiv-race-ops",
        baseBranch: "main",
        branchPrefix: "content/",
        allowlistPaths: ["public/data.json"],
        denylistPaths: ["AGENTS.md"],
        workingDir: dir,
        tokenFile: path.join(dir, "tok.json"),
        repoUrl: "https://github.com/mmw-devs/ffxiv-race-ops.git",
        preflight: { cmd: "", timeoutSeconds: 60 },
        bootstrap: { cmd: "", whenMissing: "", timeoutSeconds: 60 },
      },
    ],
    "mmw-devs/ffxiv-race-ops"
  );

  let mergedCount = 0;
  const runtime = new MmwRuntime({
    workspace: workspacePort,
    confirmation: new LoopbackWebConfirmPort({
      web,
      syncWaitMs: 0,
      autoOpenBrowser: false,
    }),
    feishu,
    repos,
    authFor: makeAuthFor(),
    brokerUrl: "https://broker.example.test",
    writeAuthFile: path.join(dir, "write-auth.json"),
    repoCacheFile: path.join(dir, "repos.json"),
    executors: {
      "race-ops.pr_merge": async (args) => {
        mergedCount += 1;
        return { merged: true, pr_number: args.pr_number };
      },
    },
  });

  const handle = createMmwMcpServer({
    runtime,
    workspacePort,
    serverName: "mmw-tools-test",
  });
  const client = new Client(
    { name: "test-client", version: "1.0.0" },
    { capabilities: { roots: { listChanged: true } } }
  );
  client.setRequestHandler(ListRootsRequestSchema, async () => ({
    roots: [{ uri: pathToFileURL(dir).href, name: "workspace" }],
  }));

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([
      handle.server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    // 1. All 15 tools advertised with annotations
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 15);
    const mergeTool = listed.tools.find((t) => t.name === "pr_merge");
    assert.equal(mergeTool?.annotations?.readOnlyHint, false);
    assert.equal(mergeTool?.annotations?.destructiveHint, true);

    // 2. Invalid arguments rejected by ajv before pipeline execution
    const invalid = await client.callTool({
      name: "repo_read",
      arguments: { wrong_field: 123 },
    });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /^\[mmw_invalid_arguments\]/);

    // 3. Status resolves workspace from client roots
    const status = await client.callTool({ name: "mmw_tools_status", arguments: {} });
    assert.equal(status.isError, undefined);
    const statusJson = JSON.parse(status.content[0].text);
    assert.equal(statusJson.workspace.mode, "managed");

    // 4. select_repo + repo_read work end-to-end
    const selected = await client.callTool({
      name: "select_repo",
      arguments: { repo: "mmw-devs/ffxiv-race-ops" },
    });
    assert.equal(selected.isError, undefined);
    const read = await client.callTool({
      name: "repo_read",
      arguments: { path: "sample.txt" },
    });
    assert.equal(read.isError, undefined);
    assert.equal(JSON.parse(read.content[0].text).content, "hello world\n");

    // 5. pr_merge returns confirmation URL; approving via HTTP lets retry succeed
    const firstMerge = await client.callTool({
      name: "pr_merge",
      arguments: { pr_number: 42 },
    });
    assert.equal(firstMerge.isError, true);
    const msg = firstMerge.content[0].text;
    assert.match(msg, /^\[mmw_confirmation_required\]/);
    const urlMatch = /确认链接：(http:\/\/127\.0\.0\.1:\d+\/confirm\/([a-f0-9]{48}))/.exec(msg);
    assert.ok(urlMatch, `expected confirmation URL in: ${msg}`);
    assert.equal(mergedCount, 0);

    const approveRes = await fetch(`${web.origin}/api/confirm/${urlMatch[2]}/decide`, {
      method: "POST",
      headers: {
        origin: web.origin,
        "x-mmw-csrf": web.csrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ decision: "approve" }),
    });
    assert.equal(approveRes.status, 200);

    const secondMerge = await client.callTool({
      name: "pr_merge",
      arguments: { pr_number: 42 },
    });
    assert.equal(secondMerge.isError, undefined);
    assert.deepEqual(JSON.parse(secondMerge.content[0].text), {
      merged: true,
      pr_number: 42,
    });
    assert.equal(mergedCount, 1);
  } finally {
    await client.close().catch(() => {});
    await handle.close().catch(() => {});
    await web.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
