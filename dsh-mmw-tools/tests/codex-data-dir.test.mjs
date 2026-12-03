import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { homedir, tmpdir } from "node:os";
import { pluginDataDir } from "../lib/util/data-dir.js";
import { installationTokenPath, writeAuthPath } from "../lib/auth/broker-auth.js";
import { feishuTokenPath } from "../lib/auth/feishu-auth.js";
import { sessionPath } from "../lib/auth/session-store.js";
import { repoRegistryCachePath } from "../lib/gate/repo-cache.js";
import { auditPath } from "../lib/util/audit.js";

test("Codex storage isolation preserves ordinary DSH defaults and explicit overrides", () => {
  const names = ["MMW_TOOLS_DATA_DIR", "DSH_MMW_TOOLS_FEISHU_TOKEN", "DSH_GITHUB_ENGINEER_SESSION",
    "DSH_MMW_TOOLS_REPOS_CACHE", "DSH_GITHUB_ENGINEER_AUDIT"];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  const paths = [installationTokenPath, writeAuthPath, feishuTokenPath, sessionPath, repoRegistryCachePath, auditPath];
  try {
    for (const name of names) delete process.env[name];
    assert.equal(pluginDataDir(), path.join(homedir(), ".dsh"));
    for (const resolve of paths) assert.equal(path.dirname(resolve()), pluginDataDir());
    const state = path.join(tmpdir(), "mmw-codex-isolated-state");
    process.env.MMW_TOOLS_DATA_DIR = state;
    for (const resolve of paths) assert.equal(path.dirname(resolve()), state);
    const separate = path.join(tmpdir(), "explicit-feishu.json");
    process.env.DSH_MMW_TOOLS_FEISHU_TOKEN = separate;
    assert.equal(feishuTokenPath(), separate, "existing explicit overrides remain supported");
    delete process.env.DSH_MMW_TOOLS_FEISHU_TOKEN;
    process.env.MMW_TOOLS_DATA_DIR = "relative-state";
    for (const resolve of paths) assert.throws(resolve, /must be an absolute directory/);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});
