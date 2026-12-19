#!/usr/bin/env node
// mcp-server/tests/pr-gh-free.test.mjs
//
// The PR tools must not depend on the `gh` CLI. These tests run with an empty
// PATH (so spawning `gh`, `git`, etc. would fail) and stub `fetch`, covering
// both the broker path and the direct GitHub REST fallback.

import path from "node:path";
import os from "node:os";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(__dirname, "..", "dist", "tools");

if (!existsSync(path.join(DIST, "pr-merge.js"))) {
  console.error("Run `pnpm build` in mcp-server first.");
  process.exit(2);
}

const { prList } = await import(pathToFileURL(path.join(DIST, "pr-list.js")).href);
const { prPreview } = await import(pathToFileURL(path.join(DIST, "pr-preview.js")).href);
const { prClose } = await import(pathToFileURL(path.join(DIST, "pr-close.js")).href);
const { prMerge } = await import(pathToFileURL(path.join(DIST, "pr-merge.js")).href);

let pass = 0;
let fail = 0;
const ok = (label) => {
  pass++;
  console.log(`  PASS  ${label}`);
};
const bad = (label, detail) => {
  fail++;
  console.error(`  FAIL  ${label}${detail ? `: ${detail}` : ""}`);
};
const eq = (a, w, label) =>
  a === w ? ok(label) : bad(label, `expected ${JSON.stringify(w)}, got ${JSON.stringify(a)}`);

const tmp = mkdtempSync(path.join(os.tmpdir(), "mmw-gh-free-"));
const authFile = path.join(tmp, "write-auth.json");
writeFileSync(authFile, JSON.stringify({ kind: "feishu", token: "fs-test" }), { mode: 0o600 });

const baseCfg = {
  workingDir: tmp,
  repoOwner: "o",
  repoName: "r",
  branchPrefix: "content/",
  baseBranch: "main",
  githubToken: "not-a-real-token",
};

const originalFetch = globalThis.fetch;
const originalPath = process.env.PATH;
process.env.PATH = "";

const seen = [];
const prJson = (overrides = {}) => ({
  number: 7,
  node_id: "PR_node7",
  state: "open",
  draft: false,
  merged_at: null,
  mergeable_state: "clean",
  html_url: "https://github.com/o/r/pull/7",
  title: "Test PR",
  created_at: "2026-01-01T00:00:00Z",
  head: { ref: "content/x", sha: "abc123" },
  base: { ref: "main" },
  ...overrides,
});

globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  seen.push({ method: init.method ?? "GET", url: u.toString() });
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  if (u.hostname === "api.github.com") {
    if (u.pathname === "/repos/o/r/pulls" && (init.method ?? "GET") === "GET") {
      return json([prJson()]);
    }
    if (u.pathname === "/repos/o/r/pulls/7" && (init.method ?? "GET") === "GET") {
      return json(prJson());
    }
    if (u.pathname === "/repos/o/r/pulls/7" && init.method === "PATCH") {
      return json(prJson({ state: "closed" }));
    }
    if (u.pathname === "/repos/o/r/pulls/7/commits") {
      return json([{ sha: "abc123", commit: { message: "feat: x" } }]);
    }
    if (u.pathname === "/repos/o/r/contents/contract/operations.json") {
      return json({ message: "Not Found" }, 404);
    }
    if (u.pathname === "/repos/o/r/commits/abc123/check-runs") {
      return json({ check_runs: [] });
    }
    if (u.pathname === "/repos/o/r/pulls/7/merge" && init.method === "PUT") {
      return json({ merged: true });
    }
    return json({ message: `unexpected ${init.method ?? "GET"} ${u.pathname}` }, 500);
  }
  if (u.hostname === "broker.test") {
    if (u.pathname === "/v1/write/pr_merge/approval") {
      return json({ approval_id: "approval-1", head_sha: "abc123" });
    }
    if (u.pathname === "/v1/write/pr_merge") {
      return json({ branch: "content/x" });
    }
    return json({ error: "unexpected broker path" }, 500);
  }
  return json({ message: `unexpected host ${u.hostname}` }, 500);
};

try {
  const list = await prList({ state: "open" }, baseCfg);
  eq(list.items.length, 1, "pr_list fallback lists the PR");
  eq(list.items[0].head_branch, "content/x", "pr_list maps head branch");
  eq(list.items[0].status, "可合并", "pr_list maps clean PR status");

  const preview = await prPreview({ pr_number: 7, wait_seconds: 0 }, baseCfg);
  eq(preview.number, 7, "pr_preview fallback reads the PR");
  eq(preview.checks.length, 0, "pr_preview fallback reads checks");

  const closed = await prClose({ pr_number: 7 }, baseCfg);
  eq(closed.closed, true, "pr_close fallback closes the PR");
  eq(closed.already, false, "pr_close fallback reports not already closed");

  const merged = await prMerge({ pr_number: 7 }, baseCfg);
  eq(merged.merged, true, "pr_merge fallback merges without gh");
  eq(merged.branch, "content/x", "pr_merge fallback returns branch");

  seen.length = 0;
  const brokerMerged = await prMerge(
    { pr_number: 7 },
    { ...baseCfg, brokerUrl: "http://broker.test", writeAuthFile: authFile }
  );
  eq(brokerMerged.merged, true, "broker-mode pr_merge succeeds without gh");
  eq(
    seen.some((r) => r.url === "http://broker.test/v1/write/pr_merge"),
    true,
    "broker-mode pr_merge reaches the broker"
  );
  eq(
    seen.some((r) => r.url.endsWith("/repos/o/r/pulls/7/merge")),
    false,
    "broker-mode pr_merge does not write to GitHub directly"
  );
} catch (err) {
  bad("unexpected error", err?.stack ?? String(err));
} finally {
  globalThis.fetch = originalFetch;
  process.env.PATH = originalPath;
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
