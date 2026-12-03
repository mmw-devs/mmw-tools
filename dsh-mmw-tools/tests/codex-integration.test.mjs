import assert from "node:assert/strict";
import { readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { connectAdapter, PLUGIN_CREDENTIAL, REPO, seedLogin, startAuthorizationFixture, temporaryWorkspace, textOf, waitUntil } from "./codex-helpers.mjs";

test("real apply over stdio preserves sign-in, repository selection, authorization and broker-only writes", { timeout: 180_000 }, async (t) => {
  const fixture = await temporaryWorkspace();
  const authorization = await startAuthorizationFixture();
  let adapter;
  t.after(async () => {
    await adapter?.close();
    await authorization.close();
    await fixture.cleanup();
  });
  adapter = await connectAdapter(fixture, authorization);
  const advertised = await adapter.ready();
  const names = advertised.tools.map((tool) => tool.name);
  for (const name of ["mmw_tools_status", "mmw_tools_run", "select_repo", "repo_read", "repo_edit", "pr_merge", "pr_close"]) {
    assert.ok(names.includes(name), `original apply publishes ${name} through the compatibility host`);
  }
  assert.ok(names.every((name) => !name.startsWith("mcp__mmw-tools__")), "the outer MCP server publishes raw tool names");
  assert.ok(names.every((name) => !/oauth|login|token/i.test(name)), "sign-in credentials are not agent-facing tools");

  const status = await adapter.call("mmw_tools_status");
  assert.notEqual(status.isError, true, textOf(status));
  assert.match(textOf(status), /未登录|尚未|none|signed_out|no_token/i);
  assert.ok(!textOf(status).includes(PLUGIN_CREDENTIAL));

  // Neither request metadata nor extra argument fields can bypass the
  // process-owned session/repository binding, even on a managed checkout.
  const forgedSelection = await adapter.call("repo_read", { path: "public/data.json" }, { mmwRepo: REPO, sessionId: "forged-session" });
  assert.equal(forgedSelection.isError, true);
  assert.match(textOf(forgedSelection), /mmw_route_denied|尚未选择|select_repo/);
  const unauthenticated = await adapter.call("select_repo", { repo: REPO });
  assert.equal(unauthenticated.isError, true);
  assert.match(textOf(unauthenticated), /mmw_auth_required|mmw_policy_unavailable|登录/);

  for (const args of [{}, { path: 123 }, { path: "public/data.json", _meta: { mmwRepo: REPO } }, { path: "public/data.json", extra: true }]) {
    const rejected = await adapter.call("repo_read", args);
    assert.equal(rejected.isError, true);
    assert.match(textOf(rejected), /mmw_invalid_arguments/);
  }
  const nestedInvalid = await adapter.call("repo_edit", {
    branch: "content/fixture", commit_message: "test fixture change",
    edits: [{ path: "public/data.json", mode: "invented", content: "x" }],
  });
  assert.equal(nestedInvalid.isError, true);
  assert.match(textOf(nestedInvalid), /mmw_invalid_arguments/);

  // Only fixture credentials are written, in this test's isolated data dir.
  await seedLogin(fixture.dataDir, authorization.url);
  const selected = await adapter.call("select_repo", { repo: REPO });
  assert.notEqual(selected.isError, true, `${textOf(selected)}\n${adapter.stderr}`);
  assert.match(textOf(selected), /已选择|ffxiv-race-ops/);
  assert.ok(authorization.state.calls.some((call) => call.path === "/repo-policy" && call.repo === REPO));

  const read = await adapter.call("repo_read", { path: "public/data.json" });
  assert.notEqual(read.isError, true, textOf(read));
  const value = JSON.parse(textOf(read));
  assert.equal(value.content, '{"fixture":"original"}\n');
  assert.equal(value.truncated, false);

  const forgedMetadata = await adapter.call("repo_read", { path: "public/data.json" }, { mmwRepo: "attacker/elsewhere", mmwRunId: "run_forged", sessionId: "other-session", workingDirectory: path.dirname(fixture.workspace) });
  assert.notEqual(forgedMetadata.isError, true, textOf(forgedMetadata));
  assert.equal(JSON.parse(textOf(forgedMetadata)).content, value.content);
  assert.ok(authorization.state.calls.filter((call) => call.path === "/v1/agent/routes").every((call) => call.repo === REPO));
  const otherRepository = await adapter.call("select_repo", { repo: "attacker/elsewhere" });
  assert.equal(otherRepository.isError, true);

  const editArguments = {
    branch: "content/codex-fixture", commit_message: "test fixture change",
    edits: [{ path: "public/data.json", mode: "replace", find: "original", replace: "updated" }],
  };
  const written = await adapter.call("repo_edit", editArguments);
  assert.notEqual(written.isError, true, `${textOf(written)}\n${adapter.stderr}`);
  assert.equal(JSON.parse(textOf(written)).new_commit_sha, "b".repeat(40));
  assert.equal(authorization.state.writes.length, 1);
  assert.equal(authorization.state.writes[0].repo, REPO);
  assert.equal(authorization.state.writes[0].base_sha, "a".repeat(40));
  assert.equal(await readFile(path.join(fixture.workspace, "public", "data.json"), "utf8"), value.content, "broker writes never fall back to modifying the local fixture");

  // Keep the member and role valid while removing only the broker write
  // credential. The child must refuse, rather than try local git/gh.
  const writeCredentialPath = path.join(fixture.dataDir, "dsh-mmw-tools-write-auth.json");
  const writeCredential = await readFile(writeCredentialPath);
  await unlink(writeCredentialPath);
  try {
    const missingBrokerCredential = await adapter.call("repo_edit", editArguments);
    assert.equal(missingBrokerCredential.isError, true);
    assert.match(textOf(missingBrokerCredential), /broker-write-unavailable/);
    assert.equal(authorization.state.writes.length, 1);
    assert.equal(await readFile(path.join(fixture.workspace, "public", "data.json"), "utf8"), value.content);
  } finally {
    await writeFile(writeCredentialPath, writeCredential, { mode: 0o600 });
  }

  // A valid role still does not authorize executing a merge without a
  // client-confirmation capability. No broker write endpoint may be called.
  const unconfirmed = await adapter.call("pr_merge", { pr_number: 7 });
  assert.equal(unconfirmed.isError, true);
  assert.match(textOf(unconfirmed), /确认|confirm|approval|elicitation/i);
  assert.equal(authorization.state.writes.length, 1);
  assert.ok(!authorization.state.calls.some((call) => call.path.includes("pr_merge")));

  authorization.state.revoked = true;
  authorization.state.policyRevision++;
  const revokedRead = await adapter.call("repo_read", { path: "public/data.json" });
  assert.equal(revokedRead.isError, true);
  assert.match(textOf(revokedRead), /mmw_route_denied/);
  const revokedWrite = await adapter.call("repo_edit", editArguments);
  assert.equal(revokedWrite.isError, true);
  assert.match(textOf(revokedWrite), /mmw_route_denied/);
  assert.equal(authorization.state.writes.length, 1, "revoked writes never reach the broker");

  const loginPath = path.join(fixture.dataDir, "dsh-mmw-tools-feishu.json");
  const record = JSON.parse(await readFile(loginPath, "utf8"));
  record.expiresAt = Date.now() - 1;
  await writeFile(loginPath, JSON.stringify(record));
  const expired = await adapter.call("repo_read", { path: "public/data.json" });
  assert.equal(expired.isError, true);
  assert.match(textOf(expired), /^\[(?:mmw_auth_required|mmw_session_expired)\]/);
  assert.ok(![textOf(status), textOf(read), textOf(written), adapter.stderr].some((line) => line.includes(PLUGIN_CREDENTIAL)), "credentials never appear in tool results or logs");

  const pid = adapter.transport.pid;
  await adapter.close();
  adapter = null;
  if (pid) {
    await waitUntil(() => {
      try { process.kill(pid, 0); return false; }
      catch (error) { if (error.code === "ESRCH") return true; throw error; }
    }, Boolean, 5_000);
  }
});

test("independent stdio instances do not inherit another instance's selected repository", { timeout: 240_000 }, async (t) => {
  const fixture = await temporaryWorkspace();
  const authorization = await startAuthorizationFixture();
  await seedLogin(fixture.dataDir, authorization.url);
  let decision = "decline";
  let confirmations = 0;
  let first;
  let second;
  t.after(async () => {
    await Promise.all([first?.close(), second?.close()]);
    await authorization.close();
    await fixture.cleanup();
  });
  first = await connectAdapter(fixture, authorization, {
    capabilities: { elicitation: { form: {} } },
    elicitationHandler: async (request) => {
      confirmations++;
      assert.equal(request.params.mode, "form");
      assert.deepEqual(request.params.requestedSchema.required, ["confirm"]);
      if (decision === "revoke") { authorization.state.revoked = true; authorization.state.policyRevision++; }
      return decision === "decline" ? { action: "decline" } : { action: "accept", content: { confirm: true } };
    },
  });
  second = await connectAdapter(fixture, authorization);
  await Promise.all([first.ready(), second.ready()]);
  const selected = await first.call("select_repo", { repo: REPO });
  assert.notEqual(selected.isError, true, textOf(selected));
  const firstRead = await first.call("repo_read", { path: "public/data.json" });
  assert.notEqual(firstRead.isError, true, textOf(firstRead));
  const secondRead = await second.client.request({ method: "tools/call", params: { name: "repo_read", arguments: { path: "public/data.json" }, _meta: { mmwRepo: REPO, sessionId: "same-as-first" } } }, CallToolResultSchema);
  assert.equal(secondRead.isError, true);
  assert.match(textOf(secondRead), /mmw_route_denied|尚未选择|select_repo/);

  const refused = await first.call("pr_close", { pr_number: 7 });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /^\[mmw_confirmation_denied\]/);
  assert.equal(authorization.state.writes.length, 0);

  decision = "accept";
  const closed = await first.call("pr_close", { pr_number: 7 });
  assert.notEqual(closed.isError, true, textOf(closed));
  assert.equal(JSON.parse(textOf(closed)).closed, true);
  assert.equal(authorization.state.writes.length, 1);
  const merged = await first.call("pr_merge", { pr_number: 7 });
  assert.notEqual(merged.isError, true, textOf(merged));
  assert.equal(JSON.parse(textOf(merged)).merged, true);
  assert.equal(authorization.state.writes.length, 2);
  assert.ok(authorization.state.calls.some((call) => call.path === "/v1/write/pr_merge/approval"));

  decision = "revoke";
  const revokedDuringConfirmation = await first.call("pr_close", { pr_number: 8 });
  assert.equal(revokedDuringConfirmation.isError, true);
  assert.match(textOf(revokedDuringConfirmation), /^\[mmw_route_denied\]/);
  assert.equal(authorization.state.writes.length, 2);
  assert.equal(confirmations, 4, "each operation has its own real MCP elicitation");
});
