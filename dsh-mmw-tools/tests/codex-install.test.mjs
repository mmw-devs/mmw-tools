import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "smol-toml";
import { updateStartupTimeout } from "../codex/install.mjs";
import { temporaryWorkspace } from "./codex-helpers.mjs";

test("startup policy preserves comments, other servers and CRLF configuration", async (t) => {
  const fixture = await temporaryWorkspace();
  t.after(() => fixture.cleanup());
  const configFile = path.join(fixture.directory, "config.toml");
  const original = [
    "# operator settings must survive", 'model = "fixture-model"',
    "[mcp_servers.other]", 'command = "other-runtime"',
    '[mcp_servers."fixture-tools"]', 'command = "node"',
    "args = ['C:\\work with spaces\\server.mjs']", "startup_timeout_ms = 1000",
    "[mcp_servers.fixture-tools.env]", 'KEEP = "unchanged"', "",
  ].join("\r\n");
  await writeFile(configFile, original, { mode: 0o600 });
  await updateStartupTimeout(configFile, "fixture-tools", 60);
  const changed = await readFile(configFile, "utf8");
  assert.ok(changed.startsWith("# operator settings must survive\r\n"));
  assert.ok(!/(?<!\r)\n/.test(changed));
  const expected = parse(original);
  delete expected.mcp_servers["fixture-tools"].startup_timeout_ms;
  expected.mcp_servers["fixture-tools"].startup_timeout_sec = 60;
  assert.deepEqual(parse(changed), expected);
  await updateStartupTimeout(configFile, "fixture-tools", 60);
  assert.equal(await readFile(configFile, "utf8"), changed, "repeat installation does not accumulate timeout fields");
});

test("ambiguous or absent MCP tables are never rewritten", async (t) => {
  const fixture = await temporaryWorkspace();
  t.after(() => fixture.cleanup());
  const configFile = path.join(fixture.directory, "config.toml");
  for (const original of [
    'model = "no-server"\n',
    "note = '''\n[mcp_servers.fixture-tools]\nstartup_timeout_sec = 1\n'''\n[mcp_servers.fixture-tools]\ncommand = 'node'\n",
  ]) {
    await writeFile(configFile, original);
    await assert.rejects(() => updateStartupTimeout(configFile, "fixture-tools", 60), /did not write|safely locate/);
    assert.equal(await readFile(configFile, "utf8"), original);
  }
  await assert.rejects(() => updateStartupTimeout(configFile, "invalid.name", 60), /invalid/);
  await assert.rejects(() => updateStartupTimeout(configFile, "fixture-tools", 0), /invalid/);
});
