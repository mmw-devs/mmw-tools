import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REPO = "mmw-devs/ffxiv-race-ops";
export const PLUGIN_CREDENTIAL = "codex-test-plugin-credential";

// Used only as an explicit --import preload by the integration subprocess.
// Startup's informational AGENTS.md check must never reach GitHub in tests.
if (process.env.MMW_CODEX_TEST_LOOPBACK_ONLY === "1") {
  const childProcess = createRequire(import.meta.url)("node:child_process");
  const originalExecFile = childProcess.execFile;
  const checkCommand = (file) => {
    if (/^gh(?:\.exe)?$/i.test(path.basename(file))) {
      throw new Error("Local gh execution disabled by Codex integration fixture");
    }
  };
  childProcess.execFile = function (file, ...args) {
    checkCommand(file);
    return originalExecFile.call(this, file, ...args);
  };
  childProcess.execFile[promisify.custom] = (file, ...args) => {
    checkCommand(file);
    return originalExecFile[promisify.custom](file, ...args);
  };
  syncBuiltinESMExports();
  const fetchImpl = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) {
      return Promise.reject(new Error("External network disabled by Codex integration fixture"));
    }
    return fetchImpl(input, init);
  };
}

export function textOf(result) {
  return (result?.content ?? []).filter((item) => item.type === "text").map((item) => item.text).join("\n");
}

export async function waitUntil(read, predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let value;
  while (Date.now() < deadline) {
    value = await read();
    if (predicate(value)) return value;
    await delay(25);
  }
  assert.fail(`Timed out waiting for adapter readiness: ${JSON.stringify(value)}`);
}

export async function temporaryWorkspace() {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "mmw-codex-test-")));
  const workspace = path.join(directory, "workspace");
  const dataDir = path.join(directory, "state");
  await mkdir(path.join(workspace, ".git"), { recursive: true });
  await mkdir(path.join(workspace, "public"), { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(workspace, ".git", "config"), `[remote "origin"]\n\turl = https://github.com/${REPO}.git\n`);
  await writeFile(path.join(workspace, ".dsh-mmw-tools.yaml"), "version: 1\n");
  await writeFile(path.join(workspace, "public", "data.json"), '{"fixture":"original"}\n');
  await writeFile(path.join(workspace, "AGENTS.md"), "Only public/data.json; content/*; npm run validate\n");
  await writeFile(path.join(workspace, "README.md"), "Local integration fixture\n");
  return {
    directory, workspace, dataDir,
    async cleanup() { await rm(directory, { recursive: true, force: true }); },
  };
}

export async function startAuthorizationFixture() {
  const state = { revoked: false, policyRevision: 1, calls: [], writes: [] };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    state.calls.push({ method: req.method, path: url.pathname, repo: url.searchParams.get("repo") });
    const send = (status, data) => {
      res.writeHead(status, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify(data));
    };
    if (req.headers.authorization !== `Bearer ${PLUGIN_CREDENTIAL}` && req.headers["x-mmw-feishu-token"] !== PLUGIN_CREDENTIAL) {
      send(401, { error: "mmw_auth_required", message: "fixture login required" });
      return;
    }
    if (url.pathname === "/v1/agent/repos") {
      send(200, {
        defaultRepo: REPO, policyRevision: state.policyRevision,
        repos: [{ key: REPO, owner: "mmw-devs", name: "ffxiv-race-ops", baseBranch: "main", branchPrefix: "content/", allowlistPaths: ["public/data.json"], denylistPaths: ["AGENTS.md"] }],
      });
    } else if (url.pathname === "/v1/agent/routes") {
      send(200, {
        contractVersion: 2, catalogRevision: "fixture-catalog", policyRevision: state.policyRevision,
        ttlSeconds: 0, repo: url.searchParams.get("repo") || REPO,
        allowed: state.revoked ? [] : ["race-ops"],
        allowedOperations: state.revoked ? [] : ["race-ops.select_repo", "race-ops.repo_read", "race-ops.repo_edit", "race-ops.pr_merge", "race-ops.pr_close", "race-ops.mmw_tools_run"],
        denied: state.revoked ? [{ toolId: "race-ops", requiredRoles: ["viewer"] }] : [],
      });
    } else if (url.pathname === "/repo-policy") {
      send(200, {
        repository: REPO, path: ".dsh-mmw-tools.yaml", sha: "fixture-policy",
        rules: { branchPrefix: "content/", allowlistPaths: ["public/data.json"], denylistPaths: ["AGENTS.md"], preflight: { cmd: "", timeoutSeconds: 30 }, bootstrap: { cmd: "", whenMissing: "node_modules", timeoutSeconds: 30 }, prDefaultDraft: true },
      });
    } else if (url.pathname === "/installation-token") {
      send(200, { token: "fixture-read-credential", expiresAt: Date.now() + 3_600_000, repository: REPO, authMode: "feishu", login: "Fixture Member", permissions: { contents: "read", pull_requests: "read" } });
    } else if (url.pathname === "/v1/read/base-sha") {
      send(200, { sha: "a".repeat(40) });
    } else if (url.pathname === "/v1/write/repo_edit") {
      if (state.revoked) {
        send(403, { error: "mmw_route_denied", message: "fixture writer revoked" });
        return;
      }
      state.writes.push(body);
      send(200, { branch: body.branch, new_commit_sha: "b".repeat(40), files_changed: body.edits.map((edit) => edit.path) });
    } else if (url.pathname === "/v1/write/pr_close") {
      if (state.revoked) { send(403, { error: "mmw_route_denied" }); return; }
      state.writes.push(body);
      send(200, { number: body.pr_number, closed: true, already: false });
    } else if (url.pathname === "/v1/write/pr_merge/approval") {
      if (state.revoked) { send(403, { error: "mmw_route_denied" }); return; }
      send(200, { approval_id: "fixture-approval", head_sha: "c".repeat(40) });
    } else if (url.pathname === "/v1/write/pr_merge") {
      if (state.revoked || body.approval_id !== "fixture-approval" || body.head_sha !== "c".repeat(40)) {
        send(403, { error: "approval-invalid" }); return;
      }
      state.writes.push(body);
      send(200, { branch: "content/codex-fixture" });
    } else {
      send(404, { error: "fixture-route-not-found" });
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

export async function seedLogin(dataDir, authServiceUrl) {
  await writeFile(path.join(dataDir, "dsh-mmw-tools-feishu.json"), JSON.stringify({
    authServiceUrl, pluginToken: PLUGIN_CREDENTIAL, expiresAt: Date.now() + 7 * 86_400_000,
    member: { id: "fixture-member", name: "Fixture Member", roles: ["editor"], isAdmin: false },
    roles: ["editor"], savedAt: Date.now(),
  }), { mode: 0o600 });
}

export async function connectAdapter(fixture, authorization, { capabilities = {}, elicitationHandler } = {}) {
  const [{ Client }, { StdioClientTransport }, { CallToolResultSchema }] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/stdio.js"),
    import("@modelcontextprotocol/sdk/types.js"),
  ]);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !/^(GHOST_|DSH_|MMW_)/.test(key)));
  Object.assign(env, {
    MMW_TOOLS_DATA_DIR: fixture.dataDir,
    MMW_TOOLS_AUTH_URL: authorization.url,
    GHOST_BROKER_URL: authorization.url,
    MMW_CODEX_TEST_LOOPBACK_ONLY: "1",
    MMW_REQUIRE_BROKER_WRITES: "1",
    NODE_OPTIONS: `--import=${pathToFileURL(import.meta.filename).href}`,
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, "codex", "server.mjs"), "--workspace", fixture.workspace],
    env, stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => { stderr += chunk.toString(); });
  const client = new Client({ name: "mmw-codex-integration", version: "1.0.0" }, { capabilities });
  if (elicitationHandler) {
    const { ElicitRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
    client.setRequestHandler(ElicitRequestSchema, elicitationHandler);
  }
  try {
    await client.connect(transport, { timeout: 120_000 });
  } catch (error) {
    await transport.close();
    throw new Error(`${error.message}\nAdapter stderr:\n${stderr}`);
  }
  return {
    client, transport,
    get stderr() { return stderr; },
    async call(name, args = {}, meta) {
      return client.request({ method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } }, CallToolResultSchema, { timeout: 15_000 });
    },
    async ready() {
      return waitUntil(() => client.listTools(), (result) => result.tools.some((tool) => tool.name === "repo_read"), 45_000);
    },
    async close() { await client.close(); },
  };
}
