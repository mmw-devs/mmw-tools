import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildInstallPlan as buildCodexPlan,
  parseInstallArgs as parseCodexArgs,
  parseWindowsCmdShim,
} from "../codex/install.mjs";
import {
  install as installAntigravity,
  parseInstallArgs as parseAntigravityArgs,
} from "../antigravity/install.mjs";
import { packageAdapters } from "../../scripts/package-adapters.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT_VERSION = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version;
const SHARED_SKILL_PATH = path.join(REPO_ROOT, "skills", "race-ops-ops", "SKILL.md");

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function findSymlinks(root) {
  const found = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        found.push(path.relative(root, full));
      } else if (st.isDirectory()) {
        stack.push(full);
      }
    }
  }
  return found;
}

test("codex install.mjs validates arguments strictly", () => {
  assert.throws(() => parseCodexArgs([]), /--workspace is required/);
  assert.throws(() => parseCodexArgs(["--workspace", "relative/dir"]), /absolute/);
  assert.throws(
    () => parseCodexArgs(["--workspace", "/tmp/ws", "--data-dir", "rel"]),
    /--data-dir must be an absolute/
  );
  assert.throws(
    () => parseCodexArgs(["--workspace", "/tmp/ws", "--name", "bad name!"]),
    /invalid --name/
  );
  assert.throws(
    () => parseCodexArgs(["--workspace", "/tmp/ws", "--confirm-mode", "unsafe"]),
    /invalid --confirm-mode/
  );

  const parsed = parseCodexArgs([
    "--workspace",
    "/tmp/ws",
    "--name",
    "mmw-race",
    "--data-dir",
    "/tmp/data",
    "--confirm-mode",
    "elicitation-only",
    "--no-browser",
    "--dry-run",
  ]);
  assert.equal(parsed.name, "mmw-race");
  assert.equal(parsed.confirmMode, "elicitation-only");
  assert.equal(parsed.noBrowser, true);
  assert.equal(parsed.dryRun, true);

  const serverMode = parseCodexArgs(["--workspace", "/tmp/ws", "--confirm-mode", "server"]);
  assert.equal(serverMode.confirmMode, "server");
});

test("codex install.mjs builds registration plan preferring bundled runtime over repo dist", async () => {
  const temp = makeTempDir("mmw-codex-plan-");
  try {
    const ws = path.join(temp, "workspace");
    const bundledBase = path.join(temp, "bundle");
    const bundledCli = path.join(bundledBase, "runtime", "cli.js");
    const fakeCodex = path.join(temp, "codex");
    mkdirSync(ws, { recursive: true });
    mkdirSync(path.dirname(bundledCli), { recursive: true });
    writeFileSync(bundledCli, "// cli\n", "utf8");
    writeFileSync(fakeCodex, "#!/bin/sh\n", "utf8");

    const options = parseCodexArgs([
      "--workspace",
      ws,
      "--data-dir",
      path.join(temp, "state"),
      "--confirm-mode",
      "elicitation-only",
      "--codex",
      fakeCodex,
    ]);
    const plan = await buildCodexPlan(options, { baseDir: bundledBase });
    assert.equal(plan.adapter, "codex");
    assert.ok(plan.server.args[0].endsWith(path.join("runtime", "cli.js")));
    assert.deepEqual(plan.server.args.slice(1, 4), ["serve", "--adapter", "codex"]);
    assert.ok(plan.server.args.includes("--confirm-mode"));
    assert.ok(plan.server.args.includes("elicitation-only"));
    assert.deepEqual(plan.registration.args.slice(0, 4), ["mcp", "add", "mmw-tools", "--"]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("codex install.mjs parses standard Windows npm .cmd shim without executing a shell", async () => {
  const fakeEntry = path.join("C:", "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
  const shim = `@ECHO off\r\n"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`;
  const resolved = await parseWindowsCmdShim(
    path.join("C:", "npm", "codex.cmd"),
    async () => shim,
    async (p) => (p.includes("codex.js") ? fakeEntry : Promise.reject(new Error("missing")))
  );
  assert.equal(resolved, fakeEntry);
});

test("antigravity install.mjs installs plugin metadata, pointer-only rule, shared skill, and absolute mcp_config.json", async () => {
  const temp = makeTempDir("mmw-agy-install-");
  try {
    const target = path.join(temp, "plugins", "mmw-tools");
    const ws = path.join(temp, "ws");
    mkdirSync(ws, { recursive: true });

    assert.throws(() => parseAntigravityArgs(["--target", "rel"]), /--target must be/);
    assert.throws(() => parseAntigravityArgs(["--workspace", "rel"]), /--workspace must be/);

    const output = [];
    const plan = await installAntigravity(
      ["--target", target, "--workspace", ws, "--no-browser"],
      { stdout: (text) => output.push(text) }
    );
    assert.equal(plan.adapter, "antigravity");
    assert.ok(output.join("").includes("Customizations / Plugins"));

    const pluginJson = JSON.parse(readFileSync(path.join(target, "plugin.json"), "utf8"));
    assert.equal(pluginJson.name, "mmw-tools");
    assert.equal(pluginJson.version, ROOT_VERSION);

    const templateMcpConfig = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "adapters", "antigravity", "mcp_config.json"), "utf8")
    );
    assert.ok(templateMcpConfig.mcpServers.mcp, "template must register server key 'mcp'");
    assert.equal(
      templateMcpConfig.mcpServers["mmw-tools"],
      undefined,
      "template must not duplicate plugin name in MCP server key"
    );

    const mcpConfig = JSON.parse(readFileSync(path.join(target, "mcp_config.json"), "utf8"));
    const server = mcpConfig.mcpServers.mcp;
    assert.ok(server, "installed mcp_config.json must register server key 'mcp'");
    assert.equal(mcpConfig.mcpServers["mmw-tools"], undefined);
    assert.equal(server.command, process.execPath);
    assert.ok(path.isAbsolute(server.args[0]));
    assert.ok(server.args.includes("--adapter"));
    assert.ok(server.args.includes("antigravity"));
    assert.ok(server.args.includes("--no-browser"));

    const noWsOutput = [];
    await installAntigravity(["--target", target, "--no-browser"], {
      stdout: (text) => noWsOutput.push(text),
    });
    assert.ok(
      noWsOutput.join("").includes("--workspace"),
      "install without --workspace should print binding guidance"
    );

    const rule = readFileSync(path.join(target, "rules", "AGENTS.md"), "utf8");
    assert.equal(rule.startsWith("---"), false, "Antigravity plugin rules/AGENTS.md must have no frontmatter");

    const installedSkill = readFileSync(
      path.join(target, "skills", "race-ops-ops", "SKILL.md"),
      "utf8"
    );
    assert.equal(installedSkill, readFileSync(SHARED_SKILL_PATH, "utf8"));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("package-adapters.mjs produces symlink-free self-contained Codex and Antigravity bundles", () => {
  const temp = makeTempDir("mmw-package-adapters-");
  try {
    const result = packageAdapters({ outDir: temp, skipBuild: true, archive: false });
    assert.equal(result.version, ROOT_VERSION);
    assert.equal(result.bundles.length, 2);

    const expectedSkill = readFileSync(SHARED_SKILL_PATH, "utf8");
    for (const bundle of result.bundles) {
      assert.deepEqual(findSymlinks(bundle.dir), [], `${bundle.name} must contain no symlinks`);
      assert.equal(
        existsSync(path.join(bundle.dir, "runtime", "node_modules", "typescript")),
        false,
        `${bundle.name} must exclude typescript`
      );
      assert.equal(
        existsSync(path.join(bundle.dir, "runtime", "node_modules", "@types")),
        false,
        `${bundle.name} must exclude @types`
      );
      assert.equal(
        readFileSync(path.join(bundle.dir, "skills", "race-ops-ops", "SKILL.md"), "utf8"),
        expectedSkill,
        `${bundle.name} must bundle root race-ops-ops SKILL.md byte-for-byte`
      );

      const help = spawnSync(process.execPath, [path.join(bundle.dir, "runtime", "cli.js"), "--help"], {
        cwd: bundle.dir,
        encoding: "utf8",
        shell: false,
        windowsHide: true,
      });
      assert.equal(help.status, 0, help.stderr);
      assert.ok(help.stdout.includes(`mmw-tools v${ROOT_VERSION}`));
    }

    const codexDir = result.bundles.find((b) => b.target === "codex").dir;
    assert.ok(existsSync(path.join(codexDir, ".codex-plugin", "plugin.json")));
    assert.ok(existsSync(path.join(codexDir, "skills", "mmw-tools-setup", "SKILL.md")));

    const agyDir = result.bundles.find((b) => b.target === "antigravity").dir;
    assert.ok(existsSync(path.join(agyDir, "plugin.json")));
    assert.ok(existsSync(path.join(agyDir, "mcp_config.json")));
    assert.ok(existsSync(path.join(agyDir, "rules", "AGENTS.md")));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
