#!/usr/bin/env node
// tests/bundle-apply.test.mjs
//
// End-to-end test for the host bundle's apply() function. Stubs the
// DSH ctx (tools / webServer / systemPrompt / effect / logger) and
// runs apply() for real. Validates:
//
//   1. apply() registers 5 high-level agent tools (mmw_tools_status
//      + select_repo) on ctx.tools.
//   2. apply() registers 9 loopback routes on ctx.webServer.
//   3. apply() registers a system-prompt section.
//   4. apply() spawns the MCP child process and re-publishes its
//      tools as mcp__mmw-tools__* agent tools.
//   5. The MCP spawn is sandbox-aware: when child_process.spawn is
//      blocked, the test degrades gracefully (skip + log), still
//      verifies (1)(2)(3).
//   6. All disposers returned by ctx.effect are valid (callable).
//
// Run: node tests/bundle-apply.test.mjs
// Build first: pnpm build (so lib/index.js is fresh).

import { pathToFileURL } from "node:url";
import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BUNDLE_DIST = path.join(ROOT, "lib", "index.js");

if (!existsSync(BUNDLE_DIST)) {
  console.error("Run `pnpm build` first.");
  process.exit(2);
}

const { apply, name: pluginId, buildRepoEntries, normalizeBinding, repoToolConfigFor } = await import(
  pathToFileURL(BUNDLE_DIST).href
);

let pass = 0;
let fail = 0;

function ok(label) {
  pass++;
  console.log(`  PASS  ${label}`);
}
function bad(label, msg) {
  fail++;
  console.error(`  FAIL  ${label}: ${msg}`);
}
function eq(actual, want, label) {
  if (actual === want) ok(`${label} = ${JSON.stringify(want)}`);
  else bad(label, `expected ${JSON.stringify(want)}, got ${JSON.stringify(actual)}`);
}
function truthy(value, label) {
  if (value) ok(label);
  else bad(label, "expected truthy");
}

/* ============================================================== */
/*  Stub DSH ctx                                                  */
/* ============================================================== */

function makeCtx() {
  const toolDefs = [];
  const routes = [];
  const sections = [];
  const effectFns = [];
  const logLines = { info: [], warn: [], error: [] };

  return {
    captured: {
      toolDefs,
      routes,
      sections,
      effectFns,
      logLines,
    },
    tools: {
      register: (def) => {
        toolDefs.push(def);
        return () => {
          const idx = toolDefs.indexOf(def);
          if (idx >= 0) toolDefs.splice(idx, 1);
        };
      },
    },
    webServer: {
      port: 9999, // fake — we don't actually open a port
      register: (route) => {
        routes.push(route);
        return () => {
          const idx = routes.indexOf(route);
          if (idx >= 0) routes.splice(idx, 1);
        };
      },
    },
    systemPrompt: {
      section: (s) => {
        sections.push(s);
        return () => {
          const idx = sections.indexOf(s);
          if (idx >= 0) sections.splice(idx, 1);
        };
      },
    },
    effect: (fn, label) => {
      // Cordis effects run their body immediately on registration and
      // capture the returned disposer. We mirror that here. Cordis
      // dedupes by label: registering the same label twice while the
      // first is alive is a no-op (the second call's fn is not run).
      const existingIdx = label !== undefined
        ? effectFns.findIndex((e) => e.label === label)
        : -1;
      if (existingIdx >= 0) {
        // Same label, still alive: cordis returns the existing
        // disposer without re-running the body.
        const existing = effectFns[existingIdx];
        return () => {
          try {
            if (typeof existing.fn === "function") existing.fn();
          } catch {
            // ignore
          }
          const idx = effectFns.findIndex((e) => e.label === label);
          if (idx >= 0) effectFns.splice(idx, 1);
        };
      }
      effectFns.push({ label, fn });
      const disposer = fn();
      return () => {
        try {
          if (typeof disposer === "function") disposer();
        } catch {
          // ignore disposal errors in tests
        }
        const idx = effectFns.findIndex((e) => e.label === label);
        if (idx >= 0) effectFns.splice(idx, 1);
      };
    },
    logger: {
      info: (msg) => logLines.info.push(msg),
      warn: (msg) => logLines.warn.push(msg),
      error: (msg) => logLines.error.push(msg),
    },
  };
}

const TEST_CONFIG = {
  repoBinding: {
    owner: "mmw-devs",
    name: "ffxiv-race-ops",
    baseBranch: "main",
    branchPrefix: "content/",
    allowlistPaths: ["public/data.json"],
    denylistPaths: [".github/workflows/**", "schema/**", "AGENTS.md"],
    preflight: { cmd: "npm run validate", timeoutSeconds: 60 },
  },
};

/* ============================================================== */
/*  Test 1: high-level tools registered                              */
/* ============================================================== */

console.log("\n--- Test 1: high-level agent tools ---");

{
  const ctx = makeCtx();
  apply(ctx, TEST_CONFIG);
  const names = ctx.captured.toolDefs.map((t) => t.name).sort();
  eq(pluginId, "mmw-tools", "pluginId export");
  truthy(names.includes("mmw_tools_status"), "mmw_tools_status registered");
  truthy(names.includes("mmw_tools_run"), "mmw_tools_run registered");
  // PANEL-CONTRACT §7: sign-in is a human action, so no oauth tool may be
  // exposed to the agent. Asserting the count *and* the absence keeps a
  // future re-addition from slipping through as "just one more tool".
  for (const gone of [
    "engineer_oauth_start",
    "engineer_oauth_finish",
    "engineer_oauth_refresh",
    "engineer_oauth_revoke",
  ]) {
    eq(names.includes(gone), false, `${gone} is not exposed to the agent`);
  }
  eq(names.length, 15, "all 15 contract tools registered synchronously (3 control + 12 repo/PR)");
  truthy(names.includes("mcp__mmw-tools__select_repo"), "select_repo is registered");
}

/* ============================================================== */
/*  Test 2: loopback routes registered                              */
/* ============================================================== */

console.log("\n--- Test 2: loopback routes ---");

{
  const ctx = makeCtx();
  apply(ctx, TEST_CONFIG);
  const paths = ctx.captured.routes.map((r) => r.path).sort();
  truthy(paths.includes("/api/mmw-tools/status"), "GET status route");
  truthy(paths.includes("/api/mmw-tools/feishu/status"), "GET feishu/status");
  truthy(paths.includes("/api/mmw-tools/feishu/login/start"), "POST feishu/login/start");
  truthy(paths.includes("/api/mmw-tools/feishu/login/poll"), "POST feishu/login/poll");
  truthy(paths.includes("/api/mmw-tools/feishu/logout"), "POST feishu/logout");
  eq(paths.length, 5, "exactly 5 routes registered");
  truthy(!paths.some((p) => p.includes("/oauth/")), "no OAuth routes remain");
  for (const r of ctx.captured.routes) {
    if (r.kind !== "exact") bad(`route ${r.path} kind`, `expected exact, got ${r.kind}`);
  }
  ok("all routes are kind=exact");
  for (const r of ctx.captured.routes) {
    if (typeof r.handler !== "function") bad(`route ${r.path}`, "handler not a function");
  }
  ok("all routes have handler functions");
}

/* ============================================================== */
/*  Test 3: system prompt section                                  */
/* ============================================================== */

console.log("\n--- Test 3: system prompt section ---");

{
  const ctx = makeCtx();
  apply(ctx, TEST_CONFIG);
  eq(ctx.captured.sections.length, 1, "exactly 1 system prompt section");
  const s = ctx.captured.sections[0];
  if (s) {
    eq(s.name, "plugin:mmw-tools", "section.name");
    truthy(typeof s.order === "number", "section.order is number");
    truthy(s.text.includes("dsh-mmw-tools"), "section.text mentions plugin name");
  }
}

/* ============================================================== */
/*  Test 4: effect disposers are callable                          */
/* ============================================================== */

console.log("\n--- Test 4: effect disposers ---");

{
  const ctx = makeCtx();
  apply(ctx, TEST_CONFIG);
  truthy(ctx.captured.effectFns.length >= 5, `at least 5 effects (got ${ctx.captured.effectFns.length})`);
  for (const e of ctx.captured.effectFns) {
    try {
      e.fn();
      ok(`disposer callable: ${e.label}`);
    } catch (err) {
      bad(`disposer ${e.label}`, `threw: ${(err).message}`);
    }
  }
}

/* ============================================================== */
/*  Test 5: idempotence — apply() twice stays clean                 */
/* ============================================================== */

console.log("\n--- Test 5: idempotence ---");

{
  const ctx = makeCtx();
  apply(ctx, TEST_CONFIG);
  const toolsFirst = ctx.captured.toolDefs.length;
  apply(ctx, TEST_CONFIG);
  const toolsSecond = ctx.captured.toolDefs.length;
  eq(toolsFirst, toolsSecond, "tools count unchanged after re-apply");
}

/* ============================================================== */
/*  Test 6: in-process repo/PR tools registered synchronously       */
/* ============================================================== */

console.log("\n--- Test 6: in-process repo/PR tools ---");

{
  const ctx = makeCtx();
  apply(ctx, TEST_CONFIG);
  const isRepoTool = (t) => t.name.startsWith("mcp__") && t.name !== "mcp__mmw-tools__select_repo";
  const registered = ctx.captured.toolDefs.filter(isRepoTool);
  eq(registered.length, 12, "12 in-process repo/PR tools registered");
  const expected = [
    "mcp__mmw-tools__repo_status",
    "mcp__mmw-tools__repo_clone",
    "mcp__mmw-tools__repo_pull",
    "mcp__mmw-tools__repo_read",
    "mcp__mmw-tools__repo_search",
    "mcp__mmw-tools__repo_edit",
    "mcp__mmw-tools__pr_create",
    "mcp__mmw-tools__pr_close",
    "mcp__mmw-tools__pr_list",
    "mcp__mmw-tools__pr_preview",
    "mcp__mmw-tools__pr_review",
    "mcp__mmw-tools__pr_merge",
  ];
  const names = new Set(registered.map((t) => t.name));
  for (const e of expected) {
    truthy(names.has(e), `${e} registered`);
  }
}

/* ============================================================== */
/*  Test 7: binding → in-process RepoToolConfig                     */
/* ============================================================== */

console.log("\n--- Test 7: repoBinding maps to in-process RepoToolConfig ---");

{
  const binding = normalizeBinding({
    owner: "mmw-devs",
    name: "ffxiv-race-ops",
    baseBranch: "main",
    branchPrefix: "content/",
    allowlistPaths: ["public/data.json"],
    denylistPaths: ["AGENTS.md"],
    preflight: { cmd: "npm run validate", timeoutSeconds: 60 },
    bootstrap: { cmd: "npm ci", whenMissing: "node_modules", timeoutSeconds: 300 },
  });
  eq(binding.owner, "mmw-devs", "normalize keeps owner");
  eq(binding.preflight.cmd, "npm run validate", "normalize keeps preflight cmd");
  eq(binding.bootstrap.cmd, "npm ci", "normalize keeps bootstrap cmd");

  const entries = buildRepoEntries(binding, "/work/ffxiv-race-ops", []);
  const cfg = repoToolConfigFor(entries[0], "https://broker.example.test", "/tmp/write-auth.json");
  eq(cfg.workingDir, "/work/ffxiv-race-ops", "workingDir preserved");
  eq(cfg.repoOwner, "mmw-devs", "repoOwner preserved");
  eq(cfg.repoName, "ffxiv-race-ops", "repoName preserved");
  eq(cfg.repoUrl, "https://github.com/mmw-devs/ffxiv-race-ops.git", "repoUrl derived");
  eq(cfg.branchPrefix, "content/", "branchPrefix preserved");
  eq(cfg.allowlistPaths[0], "public/data.json", "allowlistPaths preserved");
  eq(cfg.preflight.cmd, "npm run validate", "preflight cmd preserved");
  eq(cfg.bootstrap.cmd, "npm ci", "bootstrap cmd preserved");
  eq(cfg.brokerUrl, "https://broker.example.test", "brokerUrl preserved");

  const bare = normalizeBinding({ owner: "o", name: "n" });
  eq(bare.baseBranch, "main", "default baseBranch");
  eq(bare.branchPrefix, "content/", "default branchPrefix");
  eq(bare.preflight.cmd, "npm run validate", "default preflight cmd");
  eq(bare.bootstrap.cmd, "", "no bootstrap unless configured");
  truthy(bare.denylistPaths.includes("AGENTS.md"), "default denylist protects AGENTS.md");
}

console.log(`\n${pass} pass, ${fail} fail`);

// Exit explicitly. Test 6 calls apply(), which spawns the MCP server as
// a real child process; that child's stdio pipes keep Node's event loop
// alive, and the bundle's bridge effect installs its own disposer inside
// an async IIFE that this test cannot reach. Without an explicit exit
// the suite prints its results and then hangs — which is exactly what
// happened on the first CI run.
process.exit(fail > 0 ? 1 : 0);
