# Testing

The suite is layered by *what it needs to run*, not by what it tests.
That distinction matters here: the most valuable layer needs a real
subprocess, which not every sandbox permits.

## The layers

| Layer | Command | Needs | Runs where |
|---|---|---|---|
| Pure logic and shape | `pnpm check` | `git` on `PATH` for the read-cache mirror test | anywhere with git |
| Core package | `node --test packages/core/tests/*.test.mjs` | `git` on `PATH` for broker-read clone/pull | anywhere with git |
| Standalone MCP runtime | `(cd packages/mcp-runtime && pnpm build && pnpm test)` | loopback HTTP | CI, normal terminal |
| Real git | `pnpm test:integration` | `git` on `PATH`, spawn with piped stdio | CI, normal terminal |
| Real GitHub | none | a scratch repository, a Feishu login, and the broker | manual, see below |

### `pnpm check`

Typecheck, namespace consistency, the in-process suites, and a pack-contents
assertion. No network; the read-cache suite creates a temporary local git
repository to exercise the broker mirror, so `git` must be on `PATH`. Package metadata changes
are covered by `check:namespace` (id/name/version) and `check:pack` (shipped
file list); no runtime suite asserts `description` or `keywords`. Safe to run anywhere,
and it is what a contributor should run before every commit.

Manifest metadata changes (`description`, `keywords`, `private`) are not
behavioral tests; `check:pack` covers packaging and `check:namespace` covers
the names. The MCP bridge's strict output schema is enforced by the host at
call time; the in-process suite covers registration and routing, not a live
host validation.

| Suite | Asserts |
|---|---|
| `tests/skills.test.mjs` | the skill catalog and `race-ops-ops` instructions |
| `tests/client-bundle.test.mjs` | the `__ModuleLoader__` shape of `lib/client.js`, the single `settings.section` registration, and that `apply` ignores DSH's synced-config proxy argument |
| `tests/bundle-apply.test.mjs` | `apply()` registers its tools, routes and prompt section; disposers; idempotence |
| `tests/feishu-gate.test.mjs` | authorization tables, repository-scoped `?repo=` requests and per-repository cache, gate decisions (including `pr_review` / `pr_merge` / `pr_close` asks), refusal-code prefixes, token rotation and refresh |
| `tests/repo-selection.test.mjs` | repository registry (case, idempotence, switching refused), gate before/after `select_repo`, `select_repo` allowed while the route table lags, registry-only repository resolved after refresh through the single replaced registry and per-repository auth resolver, no-registry compatibility, `buildRepoEntries` and the `MMW_REPOS` table, registry-cache overlay and round-trip, scoped grant table selection and cross-repository `[mmw_contract_mismatch]` |
| `mmw-tools-broker/tests/core.test.mjs` (policy section) | `.dsh-mmw-tools.yaml` parsing: quoted/bare/inline lists, preflight/bootstrap, `prDefaultDraft`, non-v1 and missing-`/` rejection (run from repo root) |
| `mmw-tools-broker/tests/server.test.mjs` (policy section) | `GET /repo-policy?repo=` returns the parsed rules and forwards the Feishu token (run from repo root) |
| `tests/workspace-guard.test.mjs` | workspace relevance, status/`select_repo` exemptions, `repo_clone` bootstrap, neutral refusals, symlinked and case-variant spellings of one directory |
| `tests/workspace-mode.test.mjs` | registry + `origin` remote + policy-file marker: managed/unmanaged/mismatch/bootstrap/unknown, scp/https remotes, `.git` file/worktree |
| `tests/routes-integration.test.mjs` | real HTTP against the loopback routes (loopback fence, method, malformed body) |
| `tests/mmw-tools-run.test.mjs` | input validation, branch slug, excerpts, redaction, truncation |
| `tests/audit.test.mjs` | deep redaction, rotation, write-failure handling |
| `tests/github-app.test.mjs` | installation-token flow and repository access |
| `tests/session-store.test.mjs` | credential persistence, masking, clearing |
| `tests/broker-client.test.mjs` | broker HTTP client behavior, including repo-scoped installation-token queries |
| `tests/broker-auth.test.mjs` | Feishu-only credential exchange, repo mismatch, cache-hit write-auth refresh |
| `mmw-tools-broker/tests/core.test.mjs` | broker core state and policy, read-only client tokens, write authorization, idempotency, `pr_close`, `pr_review`, Feishu identity trailers/markers, review approval state and merge gating, merge approval, base-branch contract gate, close ownership, path allow/deny, read-proxy authorization and ref checks (run from repo root) |
| `mmw-tools-broker/tests/read-cache.test.mjs` | the server-side git mirror and one-shot bundle: `baseSha`, missing branch, bundle clone, cleanup, TTL refetch, unsafe path rejection (run from repo root) |
| `mmw-tools-broker/tests/server.test.mjs` | the broker HTTP surface, both credential headers, `/v1/write/*` routing for edit/create/close/merge, and `/v1/read/*` routing/refusals (run from repo root) |
| `scripts/check-namespace-consistency.mjs` | the single version across root `package.json`, `packages/core`, `CORE_VERSION`, `packages/mcp-runtime`, and `dsh-mmw-tools`, plus the DSH plugin id/name and built client bundle |
| `scripts/check-pack-contents.mjs` | the npm tarball contains `lib/` (including `lib/core/index.js` and `lib/bundled-skills.js`) and `LICENSE`, and excludes `src/`, `tests/`, and duplicate `skills/` |

### `packages/core` tests

The former `mcp-server/tests/` unit and guard suites now live under
`packages/core/tests/` alongside the new core suites (catalog, data-dir,
broker-write-required, execution pipeline). Build `packages/core` first with
`node dsh-mmw-tools/node_modules/typescript/bin/tsc -p packages/core/tsconfig.json`,
then run `node --test packages/core/tests/*.test.mjs`.

| Suite | Asserts |
|---|---|
| `packages/core/tests/catalog.test.mjs` | generated contract catalog matches `contracts/tools.json`, including `requiresConfirmation` |
| `packages/core/tests/data-dir.test.mjs` | `MMW_TOOLS_DATA_DIR` resolution and path overrides |
| `packages/core/tests/broker-write-required.test.mjs` | `MMW_REQUIRE_BROKER_WRITES` fail-closed write guard |
| `packages/core/tests/broker-server-confirm.test.mjs` | `computeConfirmParamsHash` parity with `mmw-tools-broker`, `BrokerServerConfirmPort` hybrid flow, and loopback E2E against `mmw-tools-auth` + `mmw-tools-broker` with `strongConfirmMode=all` |
| `packages/core/tests/execution-pipeline.test.mjs` | `MmwRuntime` gate ordering, Fail-Closed confirmation, Post-Confirm Recheck, and `bootstrap` repo selection |
| `packages/core/tests/guard.test.mjs` | preflight and merge guards invoked directly |
| `packages/core/tests/pr-preview.test.mjs` | preview URL extraction and check-state parsing |
| `packages/core/tests/contract-gate.test.mjs` | op-log command extraction (CRLF, multi-block, malformed JSON) and the `agentMerge` verdict: L2 allowed; L3, L1, unknown, missing and mixed cases refused |
| `packages/core/tests/repo-status.test.mjs` | remote URL credential redaction (`redactRemoteUrl`) |
| `packages/core/tests/broker-read.test.mjs` | the broker read path against a local fake broker: bundle clone/pull, base-SHA edit, PR list mapping, preview parsing; needs `git` and skips clone/pull when the sandbox blocks subprocesses |
| `packages/core/tests/pr-gh-free.test.mjs` | PR tools never shell out to `gh` CLI and fall back to GitHub REST API |

### `packages/mcp-runtime` tests

Because the DSH adapter now invokes `packages/core` in-process, the former
`dsh-mmw-tools/mcp-server/` package and `pnpm test:smoke` were removed.
Standalone MCP transport, confirmation ports, and loopback web auth are tested
under `packages/mcp-runtime/tests/` via `(cd packages/mcp-runtime && pnpm build && pnpm test)`.

### `pnpm test:integration`

The one suite that runs the tool bodies. It builds a throwaway repository in a
temp directory — a bare `origin.git`, a `seed` clone that pushes commits, and a
`work` clone the tools operate on — then calls `repo_clone`, `repo_status`,
`repo_read`, `repo_search`, `repo_edit`, `repo_pull`, and the `pr_create` guards
directly. It covers, among other things:

- `repo_edit` preflight failure: HEAD, `git status`, and the file bytes must all
  match their pre-edit values afterwards. That is the rollback proof.
- refusals that must not leave a commit or a dirty tree (allowlist, denylist,
  base branch, branch prefix, missing `find`, ambiguous `find`, token in the
  commit message, too many edits, unimplemented `patch` mode).
- `repo_search` glob handling, which pins a v0.4.0 argument-order bug.

`pr_create` is only exercised up to its guards: the suite never pushes and never
calls the GitHub API, so it needs no network and no credentials.

### Real GitHub

Not automated. A full round trip needs a scratch repository, a Feishu login, and
the deployed broker. A human opens the `MMW Tools` settings section, completes
the Feishu browser round trip, and then the agent opens a draft PR. There is no
GitHub user login in this path. The manual procedure is in
[`PUBLISHING.md`](PUBLISHING.md) under "After release" — install into a clean
profile, run `mmw_tools_status`, then one `mmw_tools_run`, and confirm a draft PR
appears. For a manual GitHub-side intervention, use the GitHub web UI or REST
API; the plugin itself never invokes `gh` CLI.

## Why `test:integration` self-skips

`test:integration` needs `child_process.spawn` with piped stdio. Some DSH
sandboxes deny that with `EPERM`. Rather than fail — or, worse, silently pass —
the suite probes for the capability first and prints a loud `SKIP` naming what
was **not** verified:

```
  SKIP  child_process.spawn denied (EPERM) in this sandbox
        git integration suite was NOT run.
```

A skip exits `0`. That is deliberate: the suite cannot distinguish "broken" from
"cannot run here", and a red signal for an environment limitation trains people
to ignore red. CI runs it on `ubuntu-latest`, `windows-latest` and
`macos-latest`, so a skip in a developer sandbox never means a gap in the
project.

Each OS is in the matrix on purpose. Windows: path handling differs (this
repository has already tripped over backslashes in a `configPath` assertion),
and `git` behaves differently around line endings. macOS: the client runs
there, APFS is case-insensitive by default, and `/tmp` / `/var` are symlinks —
so workspace containment (realpath comparison) and denylist case folding need a
real macOS leg. Linux keeps a case-sensitive filesystem in the matrix, which is
what the literal semantics are tested against.

## Adding a test

1. If the code under test shells out, put the test in
   `tests/integration-git.test.mjs` and reuse `makeFixture()`. Do not fake `git`
   output in that suite — the point is the real thing.
2. If it does not shell out, prefer `pnpm check`: something that runs on every
   commit is worth more than something that runs on release.
3. Assertions that cannot run in the current environment must skip loudly and
   say what was skipped. Never turn an environment limitation into a silent pass.
4. Every refusal in `packages/core/src/repo/tools/` should have a case in
   `tests/integration-git.test.mjs` (for ordering and side effects) or in
   `packages/core/tests/guard.test.mjs` (for the guard itself).
5. Every gate refusal code must have a case that asserts the `[mmw_*]` prefix,
   not just the Chinese explanation. The prefix is the stable part agents branch
   on; see `contracts/ERRORS.md`.
6. An assertion whose answer depends on the filesystem must assert both
   branches rather than skipping: path-containment and denylist-case tests
   assert literal semantics on Linux and folded semantics on macOS / Windows,
   and the label says which. The only unconditional skip is a capability the
   sandbox may deny (symlink creation on Windows without developer mode,
   `child_process.spawn` with piped stdio).
