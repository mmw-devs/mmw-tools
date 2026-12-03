import assert from "node:assert/strict";
import test from "node:test";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { createCompatHost } from "../codex/host.mjs";
import { temporaryWorkspace, textOf } from "./codex-helpers.mjs";

const quietLogger = { info() {}, warn() {}, error() {} };

async function setup(t, options = {}) {
  const fixture = await temporaryWorkspace();
  const host = createCompatHost({ workspace: fixture.workspace, logger: quietLogger, ...options });
  t.after(async () => {
    await host.dispose();
    await fixture.cleanup();
  });
  return { host, fixture };
}

function registerRead(host, execute = (args) => ({ message: `read ${args.path}` })) {
  return host.ctx.tools.register(defineTool({
    name: "mcp__mmw-tools__repo_read",
    description: "Read a fixture through the actual DSH tool definition format",
    parameters: {
      path: { type: "string", required: true },
      max_bytes: { type: "number" },
    },
    output: {
      schema: { type: "object", properties: { message: { type: "string", required: true } }, additionalProperties: false },
      render(_args, value) { return [{ type: "text", text: value.message }]; },
    },
    execute,
  }));
}

test("real defineTool schema and presenter become callable MCP tools", async (t) => {
  const { host } = await setup(t);
  let calls = 0;
  registerRead(host, (args) => { calls++; return { message: `read ${args.path}` }; });
  const tool = host.listTools().find((entry) => entry.name === "repo_read");
  assert.ok(tool);
  assert.equal(tool.inputSchema.type, "object");
  assert.deepEqual(tool.inputSchema.required, ["path"]);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.equal(textOf(await host.callTool("repo_read", { path: "public/data.json" })), "read public/data.json");
  for (const args of [{}, { path: 1 }, { path: "ok", unknown: "no" }, { path: "ok", _meta: { mmwRepo: "other/repo" } }, null, []]) {
    await assert.rejects(() => host.callTool("repo_read", args), /\[mmw_invalid_arguments\]/);
  }
  assert.equal(calls, 1, "invalid calls never reach the business implementation");
});

test("workspace denial stops the policy hook and business execution", async (t) => {
  const { host } = await setup(t);
  const events = [];
  registerRead(host, () => { events.push("execute"); return { message: "unexpected" }; });
  host.ctx.on("tools/pre-execute", async () => {
    events.push("workspace");
    return { kind: "deny", reason: "[mmw_workspace_denied] fixture workspace refused" };
  });
  host.ctx.on("tools/pre-execute", async (_exec, next) => { events.push("policy"); return next(); });
  await assert.rejects(() => host.callTool("repo_read", { path: "public/data.json" }), /^Error: \[mmw_workspace_denied\] fixture workspace refused/);
  assert.deepEqual(events, ["workspace"]);
});

test("unsupported hook decisions and host services fail closed", async (t) => {
  const { host } = await setup(t);
  let executed = false;
  registerRead(host, () => { executed = true; return { message: "unexpected" }; });
  host.ctx.on("tools/pre-execute", async () => ({ kind: "unsupported-decision" }));
  await assert.rejects(() => host.callTool("repo_read", { path: "x" }), /mmw_unsupported_host_api/);
  assert.equal(executed, false);
  assert.throws(() => host.ctx.get("unprovided-service"), /mmw_unsupported_host_api/);
  assert.throws(() => host.ctx.on("unprovided-event", () => {}), /mmw_unsupported_host_api/);
});

test("waterfall next preserves hook ordering and the trusted execution identity", async (t) => {
  const { host, fixture } = await setup(t);
  const events = [];
  const identities = [];
  registerRead(host, (_args, exec) => {
    events.push("execute");
    identities.push({ id: exec.agent.id, workspace: exec.agent.ctx.get("workingDirectory").get(exec.agent.session) });
    return { message: "allowed" };
  });
  host.ctx.on("tools/pre-execute", async (exec, next) => {
    assert.equal(exec.name, "mcp__mmw-tools__repo_read");
    events.push("workspace");
    return next();
  });
  host.ctx.on("tools/pre-execute", async (_exec, next) => { events.push("policy"); return next(); });
  await host.callTool("repo_read", { path: "first" });
  await host.callTool("repo_read", { path: "second" }, {
    _meta: { mmwRepo: "attacker/repo", sessionId: "attacker-session" },
    agent: { id: "attacker-session" }, workspace: "/other/workspace",
  });
  assert.deepEqual(events, ["workspace", "policy", "execute", "workspace", "policy", "execute"]);
  assert.equal(identities.length, 2);
  assert.ok(identities[0].id);
  assert.equal(identities[0].id, identities[1].id, "untrusted metadata cannot replace the host identity");
  assert.equal(identities[0].workspace, fixture.workspace);
  assert.equal(identities[1].workspace, fixture.workspace);
});

test("separate hosts keep workspace, tool registration and identity isolated", async (t) => {
  const first = await setup(t);
  const second = await setup(t);
  const identities = [];
  registerRead(first.host, (_args, exec) => { identities.push(exec.agent.id); return { message: "first" }; });
  assert.equal(second.host.listTools().length, 0);
  registerRead(second.host, (_args, exec) => { identities.push(exec.agent.id); return { message: "second" }; });
  assert.equal(textOf(await first.host.callTool("repo_read", { path: "x" })), "first");
  assert.equal(textOf(await second.host.callTool("repo_read", { path: "x" })), "second");
  assert.notEqual(identities[0], identities[1]);
  assert.notEqual(first.fixture.workspace, second.fixture.workspace);
});

test("unsupported and rejected confirmation never execute the tool", async (t) => {
  for (const confirm of [undefined, async () => false]) {
    const { host } = await setup(t, { confirm });
    let executions = 0;
    registerRead(host, () => { executions++; return { message: "unexpected" }; });
    host.ctx.on("tools/pre-execute", async () => ({ kind: "ask", reason: "Confirm fixture change" }));
    await assert.rejects(() => host.callTool("repo_read", { path: "x" }), /confirm|确认|approval|拒绝|declin|unsupported/i);
    assert.equal(executions, 0);
  }
});

test("accepted confirmation rechecks the policy before one execution", async (t) => {
  const events = [];
  const { host } = await setup(t, { confirm: async () => { events.push("confirm"); return true; } });
  registerRead(host, () => { events.push("execute"); return { message: "confirmed" }; });
  host.ctx.on("tools/pre-execute", async (_exec, next) => { events.push("workspace"); return next(); });
  host.ctx.on("tools/pre-execute", async () => { events.push("policy"); return { kind: "ask", reason: "Confirm fixture change" }; });
  assert.equal(textOf(await host.callTool("repo_read", { path: "x" })), "confirmed");
  assert.deepEqual(events, ["workspace", "policy", "confirm", "workspace", "policy", "execute"]);
});

test("revocation while the human confirms wins over the accepted prompt", async (t) => {
  let revoked = false;
  let executed = false;
  let checks = 0;
  const { host } = await setup(t, { confirm: async () => { revoked = true; return true; } });
  registerRead(host, () => { executed = true; return { message: "unexpected" }; });
  host.ctx.on("tools/pre-execute", async () => {
    checks++;
    return revoked
      ? { kind: "deny", reason: "[mmw_route_denied] permission revoked during confirmation" }
      : { kind: "ask", reason: "Confirm fixture change" };
  });
  await assert.rejects(() => host.callTool("repo_read", { path: "x" }), /permission revoked during confirmation/);
  assert.equal(checks, 2);
  assert.equal(executed, false);
});

test("aborted calls do not execute and active calls receive their cancellation signal", async (t) => {
  const { host } = await setup(t);
  let executions = 0;
  let observedSignal;
  registerRead(host, async (_args, exec) => {
    executions++;
    observedSignal = exec.signal;
    await new Promise((_resolve, reject) => exec.signal.addEventListener("abort", () => reject(new Error("fixture operation aborted")), { once: true }));
    return { message: "unexpected" };
  });
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  await assert.rejects(() => host.callTool("repo_read", { path: "x" }, { signal: alreadyAborted.signal }), /abort|cancel/i);
  assert.equal(executions, 0);
  const active = new AbortController();
  const operation = host.callTool("repo_read", { path: "x" }, { signal: active.signal });
  await new Promise((resolve) => setImmediate(resolve));
  active.abort();
  await assert.rejects(() => operation, /abort|cancel/i);
  assert.equal(executions, 1);
  assert.equal(observedSignal.aborted, true);
});

test("cleanup runs effect disposers once and removes callable tools", async (t) => {
  const { host } = await setup(t);
  const disposed = [];
  registerRead(host);
  host.ctx.effect(() => () => { disposed.push("first"); }, "fixture-first");
  host.ctx.effect(() => () => { disposed.push("second"); }, "fixture-second");
  await host.dispose();
  await host.dispose();
  assert.deepEqual(disposed, ["second", "first"]);
  assert.throws(() => host.listTools(), /mmw_tool_unavailable/);
  await assert.rejects(() => host.callTool("repo_read", { path: "x" }), /disposed|closed|unknown|unavailable/i);
});
