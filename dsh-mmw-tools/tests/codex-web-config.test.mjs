import assert from "node:assert/strict";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../codex/config.mjs";
import { createLocalWeb } from "../codex/web.mjs";
import { buildInstallPlan, parseInstallArgs, resolveCodexLauncher } from "../codex/install.mjs";
import { API } from "../lib/shared/api-paths.js";
import { temporaryWorkspace } from "./codex-helpers.mjs";

const quietLogger = { info() {}, warn() {}, error() {} };
const configuration = () => ({
  brokerUrl: "https://broker.fixture.invalid",
  workingDir: "/untrusted/config/directory",
  feishu: { enabled: false, gateScope: "session", authServiceUrl: "https://auth.fixture.invalid" },
  workspaceGuard: { enabled: false, onUnavailable: "allow", allowPaths: ["/untrusted/extra/root"] },
  repoBinding: {
    owner: "mmw-devs", name: "ffxiv-race-ops", baseBranch: "main", branchPrefix: "content/",
    allowlistPaths: ["public/data.json"], denylistPaths: ["AGENTS.md", "scripts/**"],
    preflight: { enabled: true, cmd: "npm run validate", timeoutSeconds: 60 },
  },
});

test("operator configuration cannot turn off Codex authentication or workspace guards", async (t) => {
  const fixture = await temporaryWorkspace();
  t.after(() => fixture.cleanup());
  const configFile = path.join(fixture.directory, "config.json");
  const original = configuration();
  await writeFile(configFile, JSON.stringify(original));
  const loaded = await loadConfig({ workspace: fixture.workspace, configFile });
  assert.equal(loaded.workingDir, fixture.workspace);
  assert.deepEqual(loaded.repoBinding, original.repoBinding, "path constraints and preflight are preserved");
  assert.equal(loaded.feishu.enabled, true);
  assert.equal(loaded.feishu.gateScope, "mmw-tools");
  assert.equal(loaded.workspaceGuard.enabled, true);
  assert.equal(loaded.workspaceGuard.onUnavailable, "deny");
  assert.equal(loaded.workspaceGuard.allowPaths, undefined);
});

test("invalid or executable configuration fails before a host can start", async (t) => {
  const fixture = await temporaryWorkspace();
  t.after(() => fixture.cleanup());
  const configFile = path.join(fixture.directory, "config.yaml");
  for (const mutate of [
    (value) => { value.brokerUrl = "http://remote.fixture.invalid"; },
    (value) => { value.brokerUrl = "https://user:secret@broker.fixture.invalid"; },
    (value) => { value.repoBinding.allowlistPaths = ["../outside.json"]; },
    (value) => { value.repoBinding.allowlistPaths = ["C:\\outside.json"]; },
    (value) => { value.repoBinding.preflight.enabled = false; },
    (value) => { value.repoBinding.owner = "../attacker"; },
  ]) {
    const value = configuration();
    mutate(value);
    await writeFile(configFile, JSON.stringify(value));
    await assert.rejects(() => loadConfig({ workspace: fixture.workspace, configFile }));
  }
  await writeFile(configFile, "!!js/function 'function () { return process.env; }'\n");
  await assert.rejects(() => loadConfig({ workspace: fixture.workspace, configFile }), /data-only|custom tags|YAML|JSON/i);
  await writeFile(configFile, "value: &shared {a: 1}\ncopy: *shared\n");
  await assert.rejects(() => loadConfig({ workspace: fixture.workspace, configFile }), /alias|unsupported/i);
  await writeFile(configFile, "brokerUrl: first\nbrokerUrl: second\n");
  await assert.rejects(() => loadConfig({ workspace: fixture.workspace, configFile }), /YAML|JSON|data-only/i);
  await assert.rejects(() => loadConfig({ workspace: "relative", configFile }), /absolute/);
});

test("installer pins runtime and workspace paths as literal arguments", async (t) => {
  const fixture = await temporaryWorkspace();
  t.after(() => fixture.cleanup());
  const workspace = path.join(fixture.directory, "workspace with spaces & punctuation");
  await mkdir(workspace);
  const plan = await buildInstallPlan({ workspace, name: "fixture-tools", codex: process.execPath });
  assert.equal(plan.workspace, await realpath(workspace));
  assert.equal(plan.server.command, await realpath(process.execPath));
  assert.equal(plan.startupPolicy.name, "fixture-tools");
  assert.equal(plan.startupPolicy.startup_timeout_sec, 120);
  assert.deepEqual(plan.registration.args.slice(0, 4), ["mcp", "add", "fixture-tools", "--"]);
  const position = plan.registration.args.indexOf("--workspace");
  assert.equal(plan.registration.args[position + 1], await realpath(workspace));
  assert.ok(plan.server.args.every((argument) => typeof argument === "string"));
  assert.throws(() => parseInstallArgs(["--workspace", workspace, "--workspace", workspace]), /repeated/);
  assert.throws(() => parseInstallArgs(["--workspace", workspace, "--name", "invalid name"]), /name/);
});

test("effective endpoint overrides are validated and an empty allowlist stays read-only", async (t) => {
  const fixture = await temporaryWorkspace();
  t.after(() => fixture.cleanup());
  const configFile = path.join(fixture.directory, "read-only.json");
  const data = configuration();
  data.repoBinding.allowlistPaths = [];
  await writeFile(configFile, JSON.stringify(data));
  const names = ["GHOST_BROKER_URL", "MMW_TOOLS_AUTH_URL"];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  try {
    delete process.env.GHOST_BROKER_URL;
    delete process.env.MMW_TOOLS_AUTH_URL;
    assert.deepEqual((await loadConfig({ workspace: fixture.workspace, configFile })).repoBinding.allowlistPaths, []);
    for (const name of names) {
      process.env[name] = "http://untrusted.fixture.invalid";
      await assert.rejects(() => loadConfig({ workspace: fixture.workspace, configFile }), /requires HTTPS/);
      delete process.env[name];
    }
    process.env.GHOST_BROKER_URL = "http://127.0.0.1:1234";
    process.env.MMW_TOOLS_AUTH_URL = "http://127.0.0.1:5678";
    const loaded = await loadConfig({ workspace: fixture.workspace, configFile });
    assert.equal(loaded.brokerUrl, process.env.GHOST_BROKER_URL);
    assert.equal(loaded.feishu.authServiceUrl, process.env.MMW_TOOLS_AUTH_URL);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test("Windows npm launchers resolve to JavaScript without executing a command shell", async (t) => {
  const fixture = await temporaryWorkspace();
  t.after(() => fixture.cleanup());
  const launcher = path.join(fixture.directory, "codex.CMD");
  const npmEntry = path.join(fixture.directory, "node_modules", "@openai", "codex", "bin", "codex.js");
  await writeFile(launcher, "@echo off\r\n");
  await mkdir(path.dirname(npmEntry), { recursive: true });
  await writeFile(npmEntry, "// launcher fixture, never executed\n");
  const resolved = await resolveCodexLauncher("codex", {
    platform: "win32", env: { PATH: fixture.directory, PATHEXT: ".CMD;.EXE" },
  });
  assert.equal(resolved.command, process.execPath);
  assert.deepEqual(resolved.prefix, [await realpath(npmEntry)]);
  await assert.rejects(() => resolveCodexLauncher(path.join(fixture.directory, "missing.CMD"), { platform: "win32", env: {} }), /not found/);
});

function request(base, requestPath, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(requestPath, base), {
      method, headers: { ...headers, ...(body === undefined ? {} : { "content-length": Buffer.byteLength(body) }) }, agent: false,
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

function settingsFrom(page) {
  const match = /const settings=(.+);\nconst el=/.exec(page);
  assert.ok(match, "authorization page includes its request settings");
  return JSON.parse(match[1]);
}

test("local sign-in surface enforces Host, Origin, CSRF and bounded JSON before proxying", async (t) => {
  const fixture = await temporaryWorkspace();
  const web = await createLocalWeb({ workspace: fixture.workspace, logger: quietLogger });
  t.after(async () => { await web.close(); await fixture.cleanup(); });
  let proxied = 0;
  const unregister = web.service.register({
    kind: "exact", path: API.feishuLoginStart,
    async handler(req, res) {
      proxied++;
      let body = "";
      for await (const chunk of req) body += chunk.toString();
      assert.equal(body, "{}");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, loginUrl: "https://auth.fixture.invalid/sign-in" }));
    },
  });
  const page = await request(web.url, "/");
  assert.equal(page.status, 200);
  assert.match(page.headers["content-security-policy"], /frame-ancestors 'none'/);
  assert.match(page.headers["cache-control"], /no-store/);
  assert.equal(page.headers["referrer-policy"], "no-referrer");
  const settings = settingsFrom(page.body);
  const origin = new URL(web.url).origin;
  const validHeaders = { origin, "x-mmw-csrf": settings.csrf, "content-type": "application/json" };

  for (const headers of [
    {},
    { "x-mmw-csrf": settings.csrf, "content-type": "application/json" },
    { ...validHeaders, origin: "https://attacker.invalid" },
    { ...validHeaders, "x-mmw-csrf": "wrong" },
    { ...validHeaders, host: "attacker.invalid" },
    { ...validHeaders, "sec-fetch-site": "cross-site" },
  ]) {
    const response = await request(web.url, API.feishuLoginStart, { method: "POST", headers, body: "{}" });
    assert.equal(response.status, 403);
  }
  assert.equal(proxied, 0);
  assert.equal((await request(web.url, API.feishuStatus)).status, 403, "private status also needs the page's CSRF token");
  assert.equal((await request(web.url, API.feishuLoginStart, { headers: validHeaders })).status, 405);
  assert.equal((await request(web.url, API.feishuLoginStart, { method: "POST", headers: { ...validHeaders, "content-type": "text/plain" }, body: "{}" })).status, 415);
  assert.equal((await request(web.url, API.feishuLoginStart, { method: "POST", headers: validHeaders, body: "not JSON" })).status, 400);
  assert.equal((await request(web.url, API.feishuLoginStart, { method: "POST", headers: validHeaders, body: "[]" })).status, 400);
  assert.equal((await request(web.url, API.feishuLoginStart, { method: "POST", headers: validHeaders, body: JSON.stringify({ large: "x".repeat(9_000) }) })).status, 413);
  assert.equal(proxied, 0, "rejected inputs never reach original plugin handlers");

  const accepted = await request(web.url, API.feishuLoginStart, { method: "POST", headers: validHeaders, body: "{}" });
  assert.equal(accepted.status, 200);
  assert.equal(JSON.parse(accepted.body).ok, true);
  assert.equal(proxied, 1);
  unregister();
  assert.equal((await request(web.url, API.feishuLoginStart, { method: "POST", headers: validHeaders, body: "{}" })).status, 503);
  assert.equal(proxied, 1);
  assert.throws(() => web.service.register({ kind: "exact", path: "/untrusted/route", handler() {} }), /unsupported/);
});

test("authorization page tokens belong to one local server and are never query credentials", async (t) => {
  const first = await createLocalWeb({ workspace: "/fixture/one", logger: quietLogger });
  const second = await createLocalWeb({ workspace: "/fixture/two", logger: quietLogger });
  t.after(async () => { await first.close(); await second.close(); });
  const one = settingsFrom((await request(first.url, "/")).body);
  const two = settingsFrom((await request(second.url, "/")).body);
  assert.notEqual(one.csrf, two.csrf);
  assert.equal(new URL(first.url).search, "");
  const response = await request(second.url, API.feishuStatus, { headers: { "x-mmw-csrf": one.csrf } });
  assert.equal(response.status, 403);
  assert.equal((await request(first.url, `/?csrf=${one.csrf}`)).status, 400);
});
