# Testing

The suite is layered by *what it needs to run*, not by what it tests.
That distinction matters here: the most valuable layer needs a real
subprocess, which not every sandbox permits.

## The layers

| Layer | Command | Needs | Runs where |
|---|---|---|---|
| Pure logic and shape | `pnpm check` | `git` on `PATH` for the read-cache mirror test | anywhere with git |
| MCP server handshake | `pnpm test:smoke` | `child_process.spawn` with piped stdio | CI, normal terminal |
| Codex compatibility host | `pnpm test:codex` (also in `pnpm check`) | piped subprocesses and loopback HTTP | CI, normal terminal |
| Real git | `pnpm test:integration` | `git` on `PATH`, spawn with piped stdio | CI, normal terminal |
| Real GitHub | none | a scratch repository, a Feishu login, and the broker | manual, see below |

### `pnpm check`

Typecheck, namespace consistency, the runtime suites, and a pack-contents
assertion. No production credentials or GitHub writes are required; the startup
drift check may read a public `AGENTS.md`. The Codex suite restricts its network
to loopback HTTP and uses real stdio subprocesses. The read-cache suite creates a temporary local git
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
| `tests/codex-*.test.mjs` | actual DSH definitions through MCP, original gate ordering and refusal codes, instance isolation, local sign-in protection, installer configuration preservation, confirmation rechecks and isolated storage |
| `tests/client-bundle.test.mjs` | the `__ModuleLoader__` shape of `lib/client.js` |
| `tests/bundle-apply.test.mjs` | `apply()` registers its tools, routes and prompt section; disposers; idempotence |
| `tests/feishu-gate.test.mjs` | authorization tables, repository-scoped `?repo=` requests and per-repository cache, gate decisions (including `pr_merge` / `pr_close` asks), refusal-code prefixes, token rotation and refresh |
| `tests/repo-selection.test.mjs` | repository registry (case, idempotence, switching refused), gate before/after `select_repo`, `select_repo` allowed while the route table lags, no-registry compatibility, `buildRepoEntries` and the `MMW_REPOS` table, registry-cache overlay and round-trip, scoped grant table selection and cross-repository `[mmw_contract_mismatch]` |
| `broker/tests/core.test.mjs` (policy section) | `.dsh-mmw-tools.yaml` parsing: quoted/bare/inline lists, preflight/bootstrap, `prDefaultDraft`, non-v1 and missing-`/` rejection |
| `broker/tests/server.test.mjs` (policy section) | `GET /repo-policy?repo=` returns the parsed rules and forwards the Feishu token |
| `tests/workspace-guard.test.mjs` | workspace relevance, status/`select_repo` exemptions, `repo_clone` bootstrap, neutral refusals, symlinked and case-variant spellings of one directory |
| `tests/workspace-mode.test.mjs` | registry + `origin` remote + policy-file marker: managed/unmanaged/mismatch/bootstrap/unknown, scp/https remotes, `.git` file/worktree |
| `tests/routes-integration.test.mjs` | real HTTP against the loopback routes (loopback fence, method, malformed body) |
| `tests/mmw-tools-run.test.mjs` | input validation, branch slug, excerpts, redaction, truncation |
| `tests/audit.test.mjs` | deep redaction, rotation, write-failure handling |
| `tests/github-app.test.mjs` | installation-token flow and repository access |
| `tests/session-store.test.mjs` | credential persistence, masking, clearing |
| `tests/broker-client.test.mjs` | broker HTTP client behavior, including repo-scoped installation-token queries |
| `tests/broker-auth.test.mjs` | Feishu-only credential exchange, repo mismatch, cache-hit write-auth refresh |
| `broker/tests/core.test.mjs` | broker core state and policy, read-only client tokens, write authorization, idempotency, `pr_close`, merge approval, base-branch contract gate, close ownership, path allow/deny, read-proxy authorization and ref checks |
| `broker/tests/read-cache.test.mjs` | the server-side git mirror and one-shot bundle: `baseSha`, missing branch, bundle clone, cleanup, TTL refetch, unsafe path rejection |
| `broker/tests/server.test.mjs` | the broker HTTP surface, both credential headers, `/v1/write/*` routing for edit/create/close/merge, and `/v1/read/*` routing/refusals |
| `scripts/check-namespace-consistency.mjs` | the plugin id agrees across the manifest, source and built client bundle |
| `scripts/check-pack-contents.mjs` | the npm tarball contains `lib/`, `mcp-server/dist/`, and `LICENSE`, and excludes `src/`, `tests/` |

### `mcp-server` unit tests

`mcp-server/tests/*.test.mjs` import the built `mcp-server/dist/` modules and
assert the server-side guards. Most are in-process; broker-read tests use
loopback HTTP and git, and lifecycle tests spawn the stdio child.
`pnpm -C mcp-server test` runs them; the plugin's `pnpm check` does not,
because they need the MCP build output.

| Suite | Asserts |
|---|---|
| `tests/guard.test.mjs` | preflight and merge guards invoked directly |
| `tests/pr-preview.test.mjs` | preview URL extraction and check-state parsing |
| `tests/contract-gate.test.mjs` | op-log command extraction (CRLF, multi-block, malformed JSON) and the `agentMerge` verdict: L2 allowed; L3, L1, unknown, missing and mixed cases refused |
| `tests/repo-status.test.mjs` | remote URL credential redaction (`redactRemoteUrl`) |
| `tests/tools-list-schema.test.mjs` | the advertised `tools/list` input schemas |
| `tests/broker-read.test.mjs` | the broker read path against a local fake broker: bundle clone/pull, base-SHA edit, PR list mapping, preview parsing; needs `git` and skips clone/pull when the sandbox blocks subprocesses |
| `tests/broker-write-required.test.mjs` | required-broker mode refuses missing or partially written credentials without enabling legacy writes |
| `tests/stdio-lifecycle.test.mjs` | the MCP child exits cleanly on stdin EOF and a broken stdout pipe, including a disconnect during initialization |

### `pnpm test:smoke`

Starts `mcp-server/dist/index.js` as a real stdio child, performs the JSON-RPC
handshake, and asserts `tools/list` advertises the MCP tools with object input
schemas. The lifecycle and Codex suites also exercise `StdioServerTransport`.

### `pnpm test:integration`

This suite runs local git tool bodies. It builds a throwaway repository in a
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
calls `gh`, so it needs no network and no credentials.

### Real GitHub

The Codex integration tests use only local fixture credentials and a loopback
authorization/broker server. They start the original plugin and MCP child,
exercise reads and broker writes, deny missing or revoked authorization and
missing broker credentials, and test real MCP elicitation. The fixture forbids
external fetches and local `gh` execution. This does not establish production
account authorization or a real GitHub PR round trip.

The required-broker regression in the MCP project separately verifies that
credential disappearance and partial files cannot reactivate local writes.
The same `pnpm check` invocation runs the Codex tests on every existing CI OS;
the additional local tests require subprocess and loopback permissions.

Not automated. A full round trip needs a scratch repository, a Feishu login, and
the deployed broker. A human opens the `MMW Tools` settings section, completes
the Feishu browser round trip, and then the agent opens a draft PR. There is no
GitHub user login in this path. The manual procedure is in
[`PUBLISHING.md`](PUBLISHING.md) under "After release" — install into a clean
profile, run `mmw_tools_status`, then one `mmw_tools_run`, and confirm a draft PR
appears. For a manual GitHub-side intervention, use `gh`; it is not part of the
plugin.

## Why two suites self-skip

Both `test:smoke` and `test:integration` need `child_process.spawn` with piped
stdio. Some DSH sandboxes deny that with `EPERM`. Rather than fail — or, worse,
silently pass — each suite probes for the capability first and prints a loud
`SKIP` naming what was **not** verified:

```
  SKIP  child_process.spawn denied (EPERM) in this sandbox
        The MCP server was NOT started; stdio transport is unverified.
```

A skip exits `0`. That is deliberate: the suite cannot distinguish "broken" from
"cannot run here", and a red signal for an environment limitation trains people
to ignore red. CI runs both suites on `ubuntu-latest`, `windows-latest` and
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
4. Every refusal in `mcp-server/src/tools/` should have a case in
   `tests/integration-git.test.mjs` (for ordering and side effects) or in
   `mcp-server/tests/guard.test.mjs` (for the guard itself).
5. Every gate refusal code must have a case that asserts the `[mmw_*]` prefix,
   not just the Chinese explanation. The prefix is the stable part agents branch
   on; see `contracts/ERRORS.md`.
6. An assertion whose answer depends on the filesystem must assert both
   branches rather than skipping: path-containment and denylist-case tests
   assert literal semantics on Linux and folded semantics on macOS / Windows,
   and the label says which. The only unconditional skip is a capability the
   sandbox may deny (symlink creation on Windows without developer mode,
   `child_process.spawn` with piped stdio).
