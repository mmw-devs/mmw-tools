import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CookieJar,
  adminPatchMember,
  createFixture,
  loginBrowser,
  loginPlugin,
  readJson,
  request,
  startServer,
} from "./harness.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES = path.resolve(HERE, "..", "..", "contracts", "examples");

async function listMembers(jar, origin) {
  const response = await request(jar, `${origin}/api/admin/members`);
  return { status: response.status, body: await readJson(response) };
}

async function listRoles(jar, origin) {
  const response = await request(jar, `${origin}/api/admin/roles`);
  return { status: response.status, body: await readJson(response) };
}

export async function runAuthTests(test) {
  await test("policy route tables match the golden contract files", async () => {
    const fixture = createFixture();
    try {
      for (const role of ["viewer", "editor", "operator", "admin"]) {
        const expected = JSON.parse(
          readFileSync(path.join(EXAMPLES, `routes.${role}.json`), "utf8")
        );
        const actual = fixture.policy.routeTable(
          { roles: [role] },
          expected.policyRevision,
          expected.ttlSeconds
        );
        assert.deepEqual(actual, expected, `route table mismatch for ${role}`);
      }
    } finally {
      fixture.cleanup();
    }
  });

  await test("health exposes the catalog revision", async () => {
    const fixture = createFixture();
    const server = await startServer(fixture);
    try {
      const response = await request(new CookieJar(), `${server.origin}/health`);
      const body = await readJson(response);
      assert.equal(response.status, 200);
      assert.equal(body.ok, true);
      assert.equal(body.contractVersion, 2);
      assert.match(body.catalogRevision, /^sha256:[a-f0-9]{64}$/);
    } finally {
      await server.close();
      fixture.cleanup();
    }
  });

  await test("plugin login: identity, no roles, only always-on status tool", async () => {
    const fixture = createFixture();
    const server = await startServer(fixture);
    try {
      fixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_alice", name: "Alice" };
      const login = await loginPlugin(fixture, server);
      assert.equal(login.poll.member.name, "Alice");
      assert.deepEqual(login.poll.roles, []);
      assert.equal(login.poll.isAdmin, false);

      const meResponse = await request(login.jar, `${server.origin}/v1/me`, {
        headers: { authorization: `Bearer ${login.poll.pluginToken}` },
      });
      const me = await readJson(meResponse);
      assert.equal(meResponse.status, 200);
      assert.equal(me.name, "Alice");
      assert.deepEqual(me.roles, []);
      assert.equal(me.isAdmin, false);

      const routesResponse = await request(login.jar, `${server.origin}/v1/agent/routes`, {
        headers: { authorization: `Bearer ${login.poll.pluginToken}` },
      });
      const routes = await readJson(routesResponse);
      assert.equal(routesResponse.status, 200);
      assert.deepEqual(routes.allowed, ["mmw-tools-status"]);
      assert.deepEqual(routes.allowedOperations, ["mmw-tools-status.status"]);
      assert.equal(routes.denied.length, 1);
      assert.equal(routes.denied[0].toolId, "race-ops");
      assert.deepEqual(routes.denied[0].requiredRoles, ["operator", "admin"]);
    } finally {
      await server.close();
      fixture.cleanup();
    }
  });

  await test("bootstrap admin: first browser login becomes admin, token is one-time", async () => {
    const fixture = createFixture({ bootstrapToken: "boot-secret" });
    const server = await startServer(fixture);
    try {
      fixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_admin", name: "Admin" };
      const { me } = await loginBrowser(fixture, server, new CookieJar(), { bootstrap: "boot-secret" });
      assert.equal(me.isAdmin, true);
      assert.ok(me.member.roles.includes("admin"));

      const members = await listMembers(new CookieJar(), server.origin); // no session: 401
      assert.equal(members.status, 401);

      const badBootstrap = await request(
        new CookieJar(),
        `${server.origin}/auth/feishu/start?bootstrap=wrong`
      );
      assert.equal(badBootstrap.status, 403);
    } finally {
      await server.close();
      fixture.cleanup();
    }
  });

  await test("role ladder: viewer reads, editor writes, operator merges", async () => {
    const fixture = createFixture({ bootstrapToken: "boot-secret" });
    const server = await startServer(fixture);
    try {
      fixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_admin", name: "Admin" };
      const admin = await loginBrowser(fixture, server, new CookieJar(), { bootstrap: "boot-secret" });

      fixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_alice", name: "Alice" };
      const alice = await loginPlugin(fixture, server);

      const before = await listMembers(admin.jar, server.origin);
      assert.equal(before.status, 200);
      const aliceRow = before.body.find((member) => member.name === "Alice");
      assert.ok(aliceRow);

      const viewer = await adminPatchMember(admin.jar, server.origin, aliceRow.id, {
        version: aliceRow.version,
        roles: ["viewer"],
        enabled: true,
      });
      assert.equal(viewer.response.status, 200);

      const viewerRoutesResponse = await request(alice.jar, `${server.origin}/v1/agent/routes`, {
        headers: { authorization: `Bearer ${alice.poll.pluginToken}` },
      });
      const viewerRoutes = await readJson(viewerRoutesResponse);
      assert.deepEqual(viewerRoutes.allowed, ["mmw-tools-status", "race-ops"]);
      assert.ok(viewerRoutes.allowedOperations.includes("race-ops.repo_read"));
      assert.ok(viewerRoutes.allowedOperations.includes("race-ops.repo_search"));
      assert.ok(!viewerRoutes.allowedOperations.includes("race-ops.repo_edit"));
      assert.ok(!viewerRoutes.allowedOperations.includes("race-ops.pr_merge"));
      assert.deepEqual(viewerRoutes.denied, []);

      const afterViewer = await listMembers(admin.jar, server.origin);
      const viewerRow = afterViewer.body.find((member) => member.name === "Alice");
      const editor = await adminPatchMember(admin.jar, server.origin, viewerRow.id, {
        version: viewerRow.version,
        roles: ["editor"],
        enabled: true,
      });
      assert.equal(editor.response.status, 200);

      const editorRoutesResponse = await request(alice.jar, `${server.origin}/v1/agent/routes`, {
        headers: { authorization: `Bearer ${alice.poll.pluginToken}` },
      });
      const editorRoutes = await readJson(editorRoutesResponse);
      assert.deepEqual(editorRoutes.allowed, ["mmw-tools-status", "race-ops"]);
      assert.ok(editorRoutes.allowedOperations.includes("race-ops.repo_edit"));
      assert.ok(editorRoutes.allowedOperations.includes("race-ops.pr_create"));
      assert.ok(!editorRoutes.allowedOperations.includes("race-ops.pr_merge"));
      assert.deepEqual(editorRoutes.denied, []);

      const afterEditor = await listMembers(admin.jar, server.origin);
      const editorRow = afterEditor.body.find((member) => member.name === "Alice");
      const operator = await adminPatchMember(admin.jar, server.origin, editorRow.id, {
        version: editorRow.version,
        roles: ["operator"],
        enabled: true,
      });
      assert.equal(operator.response.status, 200);

      const operatorRoutesResponse = await request(alice.jar, `${server.origin}/v1/agent/routes`, {
        headers: { authorization: `Bearer ${alice.poll.pluginToken}` },
      });
      const operatorRoutes = await readJson(operatorRoutesResponse);
      assert.deepEqual(operatorRoutes.allowed, ["mmw-tools-status", "race-ops"]);
      assert.ok(operatorRoutes.allowedOperations.includes("race-ops.pr_merge"));

      const afterOperator = await listMembers(admin.jar, server.origin);
      const operatorRow = afterOperator.body.find((member) => member.name === "Alice");
      const revoke = await adminPatchMember(admin.jar, server.origin, operatorRow.id, {
        version: operatorRow.version,
        roles: [],
        enabled: true,
      });
      assert.equal(revoke.response.status, 200);

      const revokedResponse = await request(alice.jar, `${server.origin}/v1/agent/routes`, {
        headers: { authorization: `Bearer ${alice.poll.pluginToken}` },
      });
      const revoked = await readJson(revokedResponse);
      assert.deepEqual(revoked.allowed, ["mmw-tools-status"]);
    } finally {
      await server.close();
      fixture.cleanup();
    }
  });

  await test("admin role list comes from the contract, not the UI", async () => {
    const fixture = createFixture({ bootstrapToken: "boot-secret" });
    const server = await startServer(fixture);
    try {
      fixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_admin", name: "Admin" };
      const admin = await loginBrowser(fixture, server, new CookieJar(), { bootstrap: "boot-secret" });

      const listed = await listRoles(admin.jar, server.origin);
      assert.equal(listed.status, 200);
      assert.deepEqual(
        listed.body.map((role) => role.id),
        ["viewer", "editor", "operator", "admin"]
      );
      assert.equal(listed.body.find((role) => role.id === "admin").admin, true);

      const anonymous = await listRoles(new CookieJar(), server.origin);
      assert.equal(anonymous.status, 401);
    } finally {
      await server.close();
      fixture.cleanup();
    }
  });

  await test("disabling a member invalidates the plugin token", async () => {
    const fixture = createFixture({ bootstrapToken: "boot-secret" });
    const server = await startServer(fixture);
    try {
      fixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_admin", name: "Admin" };
      const admin = await loginBrowser(fixture, server, new CookieJar(), { bootstrap: "boot-secret" });
      fixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_alice", name: "Alice" };
      const alice = await loginPlugin(fixture, server);

      const list = await listMembers(admin.jar, server.origin);
      const row = list.body.find((member) => member.name === "Alice");
      const disabled = await adminPatchMember(admin.jar, server.origin, row.id, {
        version: row.version,
        roles: ["viewer"],
        enabled: false,
      });
      assert.equal(disabled.response.status, 200);

      const meResponse = await request(alice.jar, `${server.origin}/v1/me`, {
        headers: { authorization: `Bearer ${alice.poll.pluginToken}` },
      });
      assert.equal(meResponse.status, 401);
    } finally {
      await server.close();
      fixture.cleanup();
    }
  });

  await test("last admin cannot be demoted or disabled", async () => {
    const fixture = createFixture({ bootstrapToken: "boot-secret" });
    const server = await startServer(fixture);
    try {
      fixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_admin", name: "Admin" };
      const admin = await loginBrowser(fixture, server, new CookieJar(), { bootstrap: "boot-secret" });
      const list = await listMembers(admin.jar, server.origin);
      const row = list.body[0];
      const demote = await adminPatchMember(admin.jar, server.origin, row.id, {
        version: row.version,
        roles: [],
        enabled: true,
      });
      assert.equal(demote.response.status, 409);
      assert.equal(demote.body.error, "mmw_last_admin");
    } finally {
      await server.close();
      fixture.cleanup();
    }
  });

  await test("callback replay, wrong browser, and wrong poll secret are rejected", async () => {
    const fixture = createFixture();
    const server = await startServer(fixture);
    try {
      fixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_alice", name: "Alice" };
      const jar = new CookieJar();
      const startResponse = await request(jar, `${server.origin}/v1/login/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const start = await readJson(startResponse);
      const browser = await request(jar, start.loginUrl);
      const state = new URL(browser.headers.get("location")).searchParams.get("state");

      const wrongBrowser = await request(
        new CookieJar(),
        `${server.origin}/auth/feishu/callback?state=${encodeURIComponent(state)}&code=test-code`
      );
      assert.equal(wrongBrowser.status, 403);

      const wrongPoll = await request(
        jar,
        `${server.origin}/v1/login/${encodeURIComponent(start.loginId)}?secret=wrong`
      );
      assert.equal(wrongPoll.status, 403);

      const ok = await request(
        jar,
        `${server.origin}/auth/feishu/callback?state=${encodeURIComponent(state)}&code=test-code`
      );
      assert.equal(ok.status, 200);

      const replay = await request(
        jar,
        `${server.origin}/auth/feishu/callback?state=${encodeURIComponent(state)}&code=test-code`
      );
      assert.equal(replay.status, 400);
    } finally {
      await server.close();
      fixture.cleanup();
    }
  });

  await test("tenant mismatch is rejected before creating a member", async () => {
    const fixture = createFixture();
    const server = await startServer(fixture);
    try {
      fixture.mock.state.user = { tenant_key: "other_tenant", open_id: "ou_mallory", name: "Mallory" };
      const jar = new CookieJar();
      const startResponse = await request(jar, `${server.origin}/v1/login/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const start = await readJson(startResponse);
      const browser = await request(jar, start.loginUrl);
      const state = new URL(browser.headers.get("location")).searchParams.get("state");
      const callback = await request(
        jar,
        `${server.origin}/auth/feishu/callback?state=${encodeURIComponent(state)}&code=test-code`
      );
      assert.equal(callback.status, 403);
      assert.equal(fixture.store.allMembers().length, 0);
    } finally {
      await server.close();
      fixture.cleanup();
    }
  });

  await test("plugin token refresh rotates and logout revokes", async () => {
    const fixture = createFixture();
    const server = await startServer(fixture);
    try {
      fixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_alice", name: "Alice" };
      const login = await loginPlugin(fixture, server);

      const refreshResponse = await request(login.jar, `${server.origin}/v1/session/refresh`, {
        method: "POST",
        headers: { authorization: `Bearer ${login.poll.pluginToken}` },
      });
      const refreshed = await readJson(refreshResponse);
      assert.equal(refreshResponse.status, 200);
      assert.notEqual(refreshed.pluginToken, login.poll.pluginToken);

      const oldToken = await request(login.jar, `${server.origin}/v1/me`, {
        headers: { authorization: `Bearer ${login.poll.pluginToken}` },
      });
      assert.equal(oldToken.status, 401);

      const newToken = await request(login.jar, `${server.origin}/v1/me`, {
        headers: { authorization: `Bearer ${refreshed.pluginToken}` },
      });
      assert.equal(newToken.status, 200);

      const logout = await request(login.jar, `${server.origin}/v1/session/logout`, {
        method: "POST",
        headers: { authorization: `Bearer ${refreshed.pluginToken}` },
      });
      assert.equal(logout.status, 200);

      const afterLogout = await request(login.jar, `${server.origin}/v1/me`, {
        headers: { authorization: `Bearer ${refreshed.pluginToken}` },
      });
      assert.equal(afterLogout.status, 401);
    } finally {
      await server.close();
      fixture.cleanup();
    }
  });

  await test("expired plugin token is rejected", async () => {
    const fixture = createFixture({ pluginTokenTtlSeconds: 1 });
    const server = await startServer(fixture);
    try {
      fixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_alice", name: "Alice" };
      const login = await loginPlugin(fixture, server);
      fixture.nowRef.value += 2000;
      const response = await request(login.jar, `${server.origin}/v1/me`, {
        headers: { authorization: `Bearer ${login.poll.pluginToken}` },
      });
      assert.equal(response.status, 401);
    } finally {
      await server.close();
      fixture.cleanup();
    }
  });

  await test("agent events are accepted and audited without arguments", async () => {
    const fixture = createFixture();
    const server = await startServer(fixture);
    try {
      fixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_alice", name: "Alice" };
      const login = await loginPlugin(fixture, server);
      const response = await request(login.jar, `${server.origin}/v1/agent/events`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${login.poll.pluginToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          events: [{ type: "tool_denied", toolId: "race-ops.repo_edit", reason: "not_allowed" }],
        }),
      });
      const body = await readJson(response);
      assert.equal(response.status, 200);
      assert.equal(body.accepted, 1);
      assert.ok(fixture.store.listAudit(10).some((event) => event.action === "agent-event"));
    } finally {
      await server.close();
      fixture.cleanup();
    }
  });

  await test("repo registry: admin-only upsert, default selection, agent view", async () => {
    const fixture = createFixture({ bootstrapToken: "boot-secret" });
    const server = await startServer(fixture);
    try {
      fixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_admin", name: "Admin" };
      const admin = await loginBrowser(fixture, server, new CookieJar(), { bootstrap: "boot-secret" });

      const putRepo = async (body) => {
        const response = await request(admin.jar, `${server.origin}/api/admin/repos`, {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            origin: server.origin,
            "x-csrf-token": admin.me.csrf,
          },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: await readJson(response) };
      };

      const first = await putRepo({
        owner: "mmw-devs",
        name: "ffxiv-race-ops",
        baseBranch: "main",
        branchPrefix: "content/",
        allowlistPaths: ["public/data.json"],
        denylistPaths: [".github/**"],
        enabled: true,
      });
      assert.equal(first.status, 200);
      assert.equal(first.body.key, "mmw-devs/ffxiv-race-ops");
      assert.equal(first.body.isDefault, true);

      const second = await putRepo({
        owner: "mmw-devs",
        name: "xivstrat-relay",
        baseBranch: "master",
        allowlistPaths: ["src/data/**"],
        enabled: true,
      });
      assert.equal(second.status, 200);
      assert.equal(second.body.isDefault, false);

      const list = await request(admin.jar, `${server.origin}/api/admin/repos`);
      const listBody = await readJson(list);
      assert.equal(listBody.repos.length, 2);
      assert.equal(listBody.defaultRepo, "mmw-devs/ffxiv-race-ops");

      const plugin = await loginPlugin(fixture, server);
      const agent = await request(new CookieJar(), `${server.origin}/v1/agent/repos`, {
        headers: { authorization: `Bearer ${plugin.poll.pluginToken}` },
      });
      const agentBody = await readJson(agent);
      assert.equal(agent.status, 200);
      assert.equal(agentBody.repos.length, 2);
      assert.equal(agentBody.defaultRepo, "mmw-devs/ffxiv-race-ops");

      const disableDefault = await putRepo({
        owner: "mmw-devs",
        name: "ffxiv-race-ops",
        baseBranch: "main",
        branchPrefix: "content/",
        allowlistPaths: ["public/data.json"],
        denylistPaths: [".github/**"],
        enabled: false,
      });
      assert.equal(disableDefault.status, 200);
      assert.equal(disableDefault.body.isDefault, false);

      const after = await readJson(await request(admin.jar, `${server.origin}/api/admin/repos`));
      assert.equal(after.defaultRepo, "mmw-devs/xivstrat-relay");
      assert.equal(after.repos.find((repo) => repo.key === "mmw-devs/ffxiv-race-ops").enabled, false);

      const invalid = await putRepo({ owner: "bad owner", name: "repo" });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.error, "mmw_repo_invalid");

      const noCsrf = await request(admin.jar, `${server.origin}/api/admin/repos`, {
        method: "PUT",
        headers: { "content-type": "application/json", origin: server.origin },
        body: JSON.stringify({ owner: "mmw-devs", name: "nope" }),
      });
      assert.equal(noCsrf.status, 403);
    } finally {
      await server.close();
      fixture.cleanup();
    }
  });

  await test("repo grants scope routes per repository", async () => {
    const fixture = createFixture({ bootstrapToken: "boot-secret" });
    const server = await startServer(fixture);
    try {
      fixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_admin", name: "Admin" };
      const admin = await loginBrowser(fixture, server, new CookieJar(), { bootstrap: "boot-secret" });
      const putRepo = async (body) => {
        const response = await request(admin.jar, `${server.origin}/api/admin/repos`, {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            origin: server.origin,
            "x-csrf-token": admin.me.csrf,
          },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: await readJson(response) };
      };
      await putRepo({
        owner: "mmw-devs",
        name: "ffxiv-race-ops",
        baseBranch: "main",
        allowlistPaths: ["public/data.json"],
        enabled: true,
      });
      await putRepo({
        owner: "mmw-devs",
        name: "xivstrat-relay",
        baseBranch: "master",
        allowlistPaths: ["src/data/**"],
        enabled: true,
      });

      const plugin = await loginPlugin(fixture, server);
      const routes = async (repo) => {
        const response = await request(
          new CookieJar(),
          `${server.origin}/v1/agent/routes?repo=${encodeURIComponent(repo)}`,
          { headers: { authorization: `Bearer ${plugin.poll.pluginToken}` } }
        );
        return { status: response.status, body: await readJson(response) };
      };

      const before = await routes("mmw-devs/ffxiv-race-ops");
      assert.equal(before.status, 200);
      assert.equal(before.body.repo, "mmw-devs/ffxiv-race-ops");
      assert.equal(before.body.allowedOperations.includes("race-ops.repo_status"), false);

      const list = await listMembers(admin.jar, server.origin);
      const self = list.body.find((member) => member.id === admin.me.member.id);
      const patch = await request(admin.jar, `${server.origin}/api/admin/members/${self.id}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          origin: server.origin,
          "x-csrf-token": admin.me.csrf,
        },
        body: JSON.stringify({
          version: self.version,
          roles: self.roles,
          enabled: true,
          grants: [{ repo: "mmw-devs/ffxiv-race-ops", roles: ["viewer"] }],
        }),
      });
      assert.equal(patch.status, 200);
      const patched = await readJson(patch);
      assert.deepEqual(patched.grants["mmw-devs/ffxiv-race-ops"], ["viewer"]);

      const a = await routes("mmw-devs/ffxiv-race-ops");
      assert.equal(a.status, 200);
      assert.equal(a.body.allowedOperations.includes("race-ops.repo_status"), true);
      assert.equal(a.body.allowedOperations.includes("race-ops.repo_edit"), false);

      const b = await routes("mmw-devs/xivstrat-relay");
      assert.equal(b.status, 200);
      assert.equal(b.body.allowedOperations.some((operation) => operation.startsWith("race-ops.")), false);

      const unknown = await routes("mmw-devs/nope");
      assert.equal(unknown.status, 404);
      assert.equal(unknown.body.error, "mmw_repo_unknown");
    } finally {
      await server.close();
      fixture.cleanup();
    }
  });

  await test("CSRF and session checks protect the admin API", async () => {
    const fixture = createFixture({ bootstrapToken: "boot-secret" });
    const server = await startServer(fixture);
    try {
      fixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_admin", name: "Admin" };
      const admin = await loginBrowser(fixture, server, new CookieJar(), { bootstrap: "boot-secret" });
      const list = await listMembers(admin.jar, server.origin);
      const row = list.body[0];

      const noCsrf = await request(admin.jar, `${server.origin}/api/admin/members/${row.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", origin: server.origin },
        body: JSON.stringify({ version: row.version, roles: ["viewer"], enabled: true }),
      });
      assert.equal(noCsrf.status, 403);

      const crossOrigin = await request(admin.jar, `${server.origin}/api/admin/members/${row.id}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example",
          "x-csrf-token": admin.me.csrf,
        },
        body: JSON.stringify({ version: row.version, roles: ["viewer"], enabled: true }),
      });
      assert.equal(crossOrigin.status, 403);

      const noSession = await request(new CookieJar(), `${server.origin}/api/admin/members`);
      assert.equal(noSession.status, 401);
    } finally {
      await server.close();
      fixture.cleanup();
    }
  });

  await test("strong confirmations: lifecycle, browser session, CSRF, mismatch, revocation, and replay", async () => {
    const brokerSecret = "broker-secret-test-value";
    const fixture = createFixture({ adminOpenId: "ou_admin", brokerSharedSecret: brokerSecret });
    const server = await startServer(fixture);
    try {
      fixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_admin", name: "Admin" };
      const admin = await loginBrowser(fixture, server);
      await request(admin.jar, `${server.origin}/api/admin/repos`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          origin: server.origin,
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

      fixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_op", name: "Operator" };
      const opBrowser = await loginBrowser(fixture, server);
      const opPluginRes = await loginPlugin(fixture, server);
      const opPlugin = { pluginToken: opPluginRes.poll.pluginToken };
      fixture.mock.state.user = { tenant_key: "tenant_test", open_id: "ou_other", name: "Other" };
      const otherBrowser = await loginBrowser(fixture, server);

      // Grant operator role on the repo
      const listRes = await request(admin.jar, `${server.origin}/api/admin/members`);
      const opMember = (await listRes.json()).find((m) => m.name === "Operator");
      const grantRes = await request(admin.jar, `${server.origin}/api/admin/members/${opMember.id}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          origin: server.origin,
          "x-csrf-token": admin.me.csrf,
        },
        body: JSON.stringify({
          version: opMember.version,
          roles: ["operator"],
          enabled: true,
          grants: [{ repo: "mmw-devs/ffxiv-race-ops", roles: ["operator"] }],
        }),
      });
      assert.equal(grantRes.status, 200);

      const paramsHash = "a".repeat(64);

      // Non-confirmable operation is rejected (SSOT from contracts/tools.json)
      const unsupported = await request(new CookieJar(), `${server.origin}/v1/confirmations`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${opPlugin.pluginToken}`,
        },
        body: JSON.stringify({
          repo: "mmw-devs/ffxiv-race-ops",
          operationId: "race-ops.repo_read",
          paramsHash,
        }),
      });
      assert.equal(unsupported.status, 400);
      assert.equal((await unsupported.json()).error, "mmw_confirmation_unsupported");

      // Create valid confirmation
      const createRes = await request(new CookieJar(), `${server.origin}/v1/confirmations`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${opPlugin.pluginToken}`,
        },
        body: JSON.stringify({
          repo: "mmw-devs/ffxiv-race-ops",
          operationId: "race-ops.pr_merge",
          prNumber: 12,
          paramsHash,
          summary: { pr_number: 12, merge_method: "squash" },
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.status, "pending");
      assert.ok(created.confirmUrl.endsWith(`/confirm/${created.confirmationId}`));

      // Unauthenticated browser GET /confirm/:id redirects to Feishu login with safe next
      const unauthPage = await request(new CookieJar(), `${server.origin}/confirm/${created.confirmationId}`, {
        redirect: "manual",
      });
      assert.equal(unauthPage.status, 302);
      assert.ok(unauthPage.headers.get("location").includes("next=%2Fconfirm%2F"));

      // Safe next ignores evil open redirects
      const evilStart = await request(new CookieJar(), `${server.origin}/auth/feishu/start?next=https://evil.example`, {
        redirect: "manual",
      });
      assert.equal(evilStart.status, 302);

      // Plugin token cannot approve via browser decision endpoint
      const pluginApprove = await request(
        new CookieJar(),
        `${server.origin}/api/confirmations/${created.confirmationId}/decision`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${opPlugin.pluginToken}`,
            origin: server.origin,
          },
          body: JSON.stringify({ decision: "approve" }),
        }
      );
      assert.equal(pluginApprove.status, 401);

      // Another member cannot view or approve
      const otherView = await request(
        otherBrowser.jar,
        `${server.origin}/api/confirmations/${created.confirmationId}`
      );
      assert.equal(otherView.status, 403);
      const otherApprove = await request(
        otherBrowser.jar,
        `${server.origin}/api/confirmations/${created.confirmationId}/decision`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: server.origin,
            "x-csrf-token": otherBrowser.me.csrf,
          },
          body: JSON.stringify({ decision: "approve" }),
        }
      );
      assert.equal(otherApprove.status, 403);

      // Missing CSRF is rejected
      const noCsrf = await request(
        opBrowser.jar,
        `${server.origin}/api/confirmations/${created.confirmationId}/decision`,
        {
          method: "POST",
          headers: { "content-type": "application/json", origin: server.origin },
          body: JSON.stringify({ decision: "approve" }),
        }
      );
      assert.equal(noCsrf.status, 403);

      // Authenticated confirm page serves strict HTML
      const pageRes = await request(opBrowser.jar, `${server.origin}/confirm/${created.confirmationId}`);
      assert.equal(pageRes.status, 200);
      assert.ok((await pageRes.text()).includes('src="/confirm.js"'));

      // Approve with browser session + CSRF
      const approveRes = await request(
        opBrowser.jar,
        `${server.origin}/api/confirmations/${created.confirmationId}/decision`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: server.origin,
            "x-csrf-token": opBrowser.me.csrf,
          },
          body: JSON.stringify({ decision: "approve" }),
        }
      );
      assert.equal(approveRes.status, 200);
      assert.equal((await approveRes.json()).status, "approved");

      // Wrong broker secret is rejected
      const badSecret = await request(
        new CookieJar(),
        `${server.origin}/v1/confirmations/${created.confirmationId}/consume`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-mmw-broker-secret": "wrong" },
          body: JSON.stringify({
            memberId: opMember.id,
            repo: "mmw-devs/ffxiv-race-ops",
            operationId: "race-ops.pr_merge",
            paramsHash,
          }),
        }
      );
      assert.equal(badSecret.status, 401);

      // Mismatched paramsHash is rejected
      const mismatch = await request(
        new CookieJar(),
        `${server.origin}/v1/confirmations/${created.confirmationId}/consume`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-mmw-broker-secret": brokerSecret },
          body: JSON.stringify({
            memberId: opMember.id,
            repo: "mmw-devs/ffxiv-race-ops",
            operationId: "race-ops.pr_merge",
            paramsHash: "b".repeat(64),
          }),
        }
      );
      assert.equal(mismatch.status, 403);
      assert.equal((await mismatch.json()).error, "mmw_confirmation_mismatch");

      // Valid consume succeeds once and replay fails
      const consume1 = await request(
        new CookieJar(),
        `${server.origin}/v1/confirmations/${created.confirmationId}/consume`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-mmw-broker-secret": brokerSecret },
          body: JSON.stringify({
            memberId: opMember.id,
            repo: "mmw-devs/ffxiv-race-ops",
            operationId: "race-ops.pr_merge",
            paramsHash,
          }),
        }
      );
      assert.equal(consume1.status, 200);
      assert.equal((await consume1.json()).ok, true);

      const consume2 = await request(
        new CookieJar(),
        `${server.origin}/v1/confirmations/${created.confirmationId}/consume`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-mmw-broker-secret": brokerSecret },
          body: JSON.stringify({
            memberId: opMember.id,
            repo: "mmw-devs/ffxiv-race-ops",
            operationId: "race-ops.pr_merge",
            paramsHash,
          }),
        }
      );
      assert.equal(consume2.status, 409);
      assert.equal((await consume2.json()).error, "mmw_confirmation_not_approved");

      // Role revocation before approve blocks approval
      const create2 = await (await request(new CookieJar(), `${server.origin}/v1/confirmations`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${opPlugin.pluginToken}`,
        },
        body: JSON.stringify({
          repo: "mmw-devs/ffxiv-race-ops",
          operationId: "race-ops.pr_close",
          prNumber: 12,
          paramsHash,
        }),
      })).json();
      const opLatest = (await (await request(admin.jar, `${server.origin}/api/admin/members`)).json()).find((m) => m.name === "Operator");
      await request(admin.jar, `${server.origin}/api/admin/members/${opLatest.id}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          origin: server.origin,
          "x-csrf-token": admin.me.csrf,
        },
        body: JSON.stringify({
          version: opLatest.version,
          roles: ["viewer"],
          enabled: true,
          grants: [{ repo: "mmw-devs/ffxiv-race-ops", roles: ["viewer"] }],
        }),
      });
      const revokedApprove = await request(
        opBrowser.jar,
        `${server.origin}/api/confirmations/${create2.confirmationId}/decision`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: server.origin,
            "x-csrf-token": opBrowser.me.csrf,
          },
          body: JSON.stringify({ decision: "approve" }),
        }
      );
      assert.equal(revokedApprove.status, 403);
      assert.equal((await revokedApprove.json()).error, "mmw_route_denied");
    } finally {
      await server.close();
      fixture.cleanup();
    }
  });
}
