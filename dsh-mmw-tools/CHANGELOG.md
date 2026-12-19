# Changelog

## Unreleased — Feishu members can open and close PRs without a GitHub account, through a write proxy

### Fixed

- **No tool invokes the `gh` CLI anymore.** The repository-operation tools used
  to shell out to `gh` in every PR tool. The merge contract gate also ran
  `gh pr view` / `gh api` before the broker branch, so on a machine without `gh`
  broker-mode `pr_merge` failed with `spawn gh ENOENT`. All GitHub reads and
  writes now go through the broker when write/read credentials are present, and
  through the GitHub REST API with the installation token otherwise; the
  in-MCP merge contract check runs only in the standalone REST fallback.
  Machines no longer need `gh` installed.
- **The settings panel registers on current DSH again.** DSH passes the plugin's
  synced Config as `apply`'s second argument, a Proxy that returns a truthy
  reference object for every property name. The old `opts.runtime` probe read
  that as a React runtime and threw before the `settings.section` was
  registered. The panel now uses the bundle-scope `require("react")` directly;
  `tests/client-bundle.test.mjs` covers the Proxy argument.

### Removed

- **The plugin no longer has a GitHub user login.** The `MMW Tools` panel has
  one section and one action: Feishu login. The old GitHub OAuth round trip,
  its `/api/mmw-tools/oauth/*` routes, the second `MMW Tools 授权` settings
  section, and the GitHub-session fallback in `BrokerAuth` are gone. The broker
  still has `/session/*` for manual/break-glass use, but the plugin neither
  calls nor displays it. The broker's GitHub App installation, Feishu checks,
  write proxy, contract gate, and close ownership are unchanged.

### Added

- **A broker read proxy keeps clone/pull/base-SHA/PR metadata off GitHub.**
  `repo_clone` and `repo_pull` download a git bundle from
  `/v1/read/bundle` / `/v1/read/pull`; `repo_edit` resolves its base SHA at
  `/v1/read/base-sha`; `pr_list` and `pr_preview` use `/v1/read/pulls`,
  `/v1/read/pr`, and `/v1/read/checks`. The broker keeps one bare mirror per
  registered repository, fetches on a 15-second TTL, and streams a one-shot
  bundle. Runtime clients therefore need only the broker and auth core, not
  `github.com`, `api.github.com`, or `gh`. Enable it with
  `BROKER_READ_ENABLED=true` and `BROKER_READ_CACHE_DIR`; see
  `docs/AUTH-BROKER.md` §14.
- **Tools are scoped by workspace relevance, not by a profile-wide switch.**
  The guard now compares the session's working directory against three facts:
  the auth-core repository registry, the checkout's `origin` remote, and the
  repository's `.dsh-mmw-tools.yaml` rule marker. It reports
  `managed`/`unmanaged`/`mismatch`/`bootstrap`/`unknown`, refuses neutral
  without recommending another tool, and exposes the verdict as
  `mmw_tools_status.workspace`. `select_repo` refuses an unmanaged workspace or
  a repository that does not match the checkout. This is a relevance filter,
  not a security boundary; see `README.md` and `docs/TOOL-NAMING.md`.
- **The broker checks the merge contract at the base branch.** Before issuing
  an approval and again before merging, the broker reads
  `contract/operations.json` at the PR's **base** SHA. A PR that changes the
  contract is `contract-changed`; a malformed file is `contract-unreadable`; an
  unknown, missing, or `agentMerge:false` command is `agent-merge-denied`.
  The in-MCP check remains for the legacy path but is no longer the only gate.
- **Closing a PR checks branch ownership.** `repo_edit` records
  `<repo>#<branch> → login` when it creates a branch, and `pr_create` records
  it when it creates the first PR. `pr_close` allows the owner, or a GitHub
  trusted writer / Feishu member whose allowed operations include
  `race-ops.pr_merge`; everyone else gets `pr-not-owned`. With no record, only
  the privileged path may close. The ledger is a 0600 JSON file
  (`BROKER_OWNERSHIP_FILE`), and losing it only makes closing stricter.
- **The repository registry behind `select_repo` is the auth core, not the
  profile file.** When Feishu is enabled, `select_repo` refreshes
  `GET /v1/agent/repos` before binding, refuses repositories that are not
  enabled there, and caches the result at `~/.dsh/mmw-tools-repos.json` so the
  next plugin load can register the same tools synchronously. A failed refresh
  is `[mmw_policy_unavailable]`; an unknown or disabled repository is
  `[mmw_route_denied]`. Profiles without Feishu keep using `repos` from the
  profile.
- **One session can select one repository explicitly.** The new
  `mcp__mmw-tools__select_repo` tool (contract `race-ops.select_repo`) binds the
  session to a registered `owner/name`. Business tools refuse an unselected
  session with `[mmw_route_denied]`, and a second selection in the same session
  is refused rather than switched. The plugin sends the choice to the MCP child
  as `_meta.mmwRepo` and `MMW_REPOS`; each repository gets its own working copy,
  base branch, path lists, and installation-token file. Repository names never
  enter tool names; see `docs/TOOL-NAMING.md`.
- **Authorization is now per repository.** `GET /v1/agent/routes?repo=` derives
  the operation table only from the member's `(member, repo, role)` grants; no
  grant returns an empty table instead of falling back to global roles.
  `select_repo` reads that table before binding and refuses a repository where
  the member lacks `select_repo`; business calls fetch the same scoped table,
  and a mismatch between the table's `repo` and the session's repository is
  `[mmw_contract_mismatch]`. Grants are edited per member in the admin UI.
- **Write rules now come from the repository itself.** `.dsh-mmw-tools.yaml`
  at the base branch is read by the broker (`GET /repo-policy?repo=`) and
  overlays `allowlistPaths`, `denylistPaths`, `branchPrefix`, `preflight` and
  `bootstrap`; `pr_create` also uses its `prDefaultDraft`. A missing, invalid
  or unreachable file is `[mmw_policy_unavailable]` and fails the write or the
  `select_repo` closed instead of falling back to the profile copy. The parsed
  rules are cached for the MCP child, which re-reads them per call.
- **The broker can mint read tokens for more than one repository.**
  `BROKER_REPOS` registers extra `owner/name` entries (each may override
  `baseBranch`, `branchPrefix`, and the path lists), and
  `POST /installation-token?repo=` selects one. An unknown repository is
  refused with `403 repo-denied` instead of falling back to the default. The
  same registry now also routes write-proxy calls: every `/v1/write/*` body may
  carry `repo: "owner/name"`, and the branch prefix, base branch, path lists,
  write-token cache, idempotency key, audit record, and merge approval are all
  scoped to the selected repository. Unknown repositories are refused before
  any GitHub call.
- **`pr_merge` honours the repository's operations contract.** Before either the
  broker or the local `gh` path, it reads `contract/operations.json` at the PR
  head and refuses when any op-log `command` in the PR's commits belongs to a
  level with `agentMerge: false` (L1/L3 in `race-ops`). Unknown commands, a
  missing `command`, or a level without `agentMerge` also refuse. Repositories
  without that file are unaffected.
- **The broker accepts a Feishu plugin token as a second credential.** `POST
  /installation-token` also reads `X-MMW-Feishu-Token`, verifies it with the
  auth core (`/v1/me`, `/v1/agent/routes`), and returns a **read-only** client
  token. The org/allowlist path is unchanged, and a GitHub account is no longer
  required to clone, edit, open, or close a PR.
- **The broker proxies writes.** `POST /v1/write/repo_edit`,
  `/v1/write/pr_create`, `/v1/write/pr_close`, `/v1/write/pr_merge/approval`,
  and `/v1/write/pr_merge` re-check the exact operation on every call and use a
  write token that exists only in broker memory. `repo_edit` uses the Git Data
  API and requires `base_sha` to equal the current head; `pr_create` reuses an
  open PR for the same head; `pr_close` refuses non-`content/*` or wrong-base
  PRs and reports `already: true` for closed/merged ones; `pr_merge` needs a
  five-minute, single-use approval bound to the member, PR, and head SHA.
- The broker reads `MMW_TOOLS_AUTH_URL`, `BROKER_WRITE_ENABLED`,
  `BROKER_ALLOWLIST_PATHS`, `BROKER_DENYLIST_PATHS`, `BROKER_BASE_BRANCH`,
  `BROKER_BRANCH_PREFIX`, and `BROKER_AUDIT_LOG`; `/health` reports
  `feishuEnabled`, `writeEnabled`, `pendingApprovals`, and `idempotencyEntries`.
- The plugin tries the Feishu credential first (`FeishuAuth.credential()`),
  falls back to a GitHub session, and reports `mode: "github" | "feishu" |
  "none"` in `/api/mmw-tools/status` and `mmw_tools_status`. The GitHub panel
  labels its button `登录 GitHub（可选）` and renders no GitHub refresh/logout
  controls in Feishu mode.
- The plugin writes `~/.dsh/dsh-mmw-tools-write-auth.json` (`0600`) with the
  Feishu pluginToken or GitHub sessionToken; `repo_edit`, `pr_create`,
  `pr_close`, and `pr_merge` use it to call the broker. Without that file they
  keep the local git/`gh` path.
- **`pr_close` closes a PR without merging it.** It is a `write` operation for
  `editor` / `operator` / `admin`; the host asks the user before it runs, and an
  already closed or merged PR returns `already: true` instead of an error.

### Changed

- **The GitHub App is now `mmw-tools-app`** (renamed from `race-ops-tool`).
  App ID, installation ID, Client ID, and private key are unchanged; only the
  bot identity (`mmw-tools-app[bot]`) and the app URL change.
- **Client installation tokens are now read-only for both GitHub and Feishu.**
  A write role no longer receives `contents: write` / `pull_requests: write`;
  all writes go through `/v1/write/*`.

### Fixed

- **A cached installation token left MCP on the old write credential after a
  Feishu re-login.** The cache-hit path now re-reads the valid GitHub session
  and `FeishuAuth.credential()` and rewrites `write-auth`, so the next
  `repo_edit` / `pr_create` / `pr_merge` uses the current identity.
- **`mmw_tools_status` reported the stale GitHub session in Feishu mode.** It
  now mints the repository credential before reading the view, so the first
  call after startup reports `mode: "feishu"` and the Feishu login.
- **Expiry labels were ambiguous.** The Feishu panel shows `剩余 N 天 H 小时`
  instead of a raw minute count, and the one-hour installation token is labelled
  `仓库令牌剩余` rather than being confused with the 7-day Feishu authorization.
- **Broker token minting ignored the selected repository.** The client now sends
  `?repo=<owner/name>` for both the GitHub-session and Feishu credential paths,
  so a session bound to a non-default repository no longer gets a token for the
  default one (`repo-mismatch`).
- **`select_repo` was refused while the route table lagged.** The gate decides it
  from local session state before fetching the table; business tools still
  require `allowedOperations`.
- **`repo_status` leaked the installation token in `remote_url`.** The remote URL
  is now redacted before it is returned to the model.

### Security

- The Feishu check is server-side and repeated for every write; a process that
  calls the broker directly cannot skip the gate.
- A write-scoped installation token is no longer sent to clients. The remaining
  gap is local: a process that can read the `0600` write-auth file and send HTTP
  can request the merge approval itself. Closing that needs a host-held merge
  secret.

### Tests

- broker core/server tests cover read-only client tokens, write-disabled,
  operation denial, `base_sha` mismatch, path allow/deny, idempotency,
  approval expiry/staleness/replay, draft handling, and the HTTP write routes.
- `broker-auth` covers Feishu-only minting, Feishu-over-GitHub preference,
  fallback when the Feishu token is rejected, and no-credential behaviour.

### Platform

- **macOS is a supported client platform.** Path containment canonicalizes
  symlinks and folds case on case-insensitive filesystems (macOS APFS, Windows
  NTFS), so a valid checkout reached through `/tmp` → `/private/tmp`, a
  symlinked home, or a different letter case is no longer refused; the denylist
  folds case the same way while the allowlist stays literal (a case variant is
  still refused, fail closed). Credential files are written atomically (same
  directory temp file + `rename`), the T5 helper scripts use `os.homedir()`
  instead of `USERPROFILE`, and the CI matrix gained a `macos-latest` leg.
  Verified on macOS arm64: every suite passes, no suite self-skips, and the
  committed `lib/` + `mcp-server/dist/` rebuild byte-identically.

## Unreleased — the plugin stopped owning the session's tool set

### Fixed

- **The Feishu gate denied every tool outside the MMW Tools contract.** It is
  installed as a global `tools/pre-execute` listener, so it saw every tool
  call in the session — including the host's own `read`, `pwsh`, `glob`,
  `web_search` — and denied any name absent from `TOOL_MAP` with
  `工具 <name> 不在 MMW Tools 契约中，已拒绝`. Because a DSH profile is
  shared by every workspace it hosts, installing this plugin into one
  profile left all of those workspaces unable to read or write anything at
  all: the whole standard tool set was replaced by the plugin's own
  allowlist.

  The gate now governs only the tools it owns — `mcp__mmw-tools__*` and
  `mmw_tools_*`. Every other tool reaches the host's `next()` untouched, and
  an unknown tool *of this plugin* is still denied, because the contract
  stays authoritative inside its own namespace.

  The gate's scope is now explicit rather than implicit:
  `feishu.gateScope: "mmw-tools"` (default) or `"session"`. The latter
  restores the old exclusive-allowlist behaviour and is documented as a
  footgun for shared profiles.

- **Being installed was treated as being relevant.** A plugin is loaded per
  profile and a profile hosts every workspace, so a session opened in an
  unrelated directory still listed all eleven tools and could drive the bound
  repository from there — with error messages indistinguishable from real
  failures. Calls are now served only where the bound checkout is: each one
  compares the *session's* working directory (read synchronously from the
  host's `workingDirectory` service via `exec.agent.session`, no filesystem
  I/O) against the checkout, and otherwise refuses with
  `mmw-tools 只在绑定仓库的工作区可用（当前会话目录：…；允许：…）`. The check
  runs per call, so a mid-session `cd` in or out of the repository takes
  effect immediately.

### Added

- **Operation-level role ladder.** `contracts/tools.json` now sets `roles` on
  every `race-ops` operation: `viewer` gets the read-only set, `editor` adds
  worktree/pull/edit/PR creation, and `operator` / `admin` keep `pr_merge` and
  `mmw_tools_run`. The gate already checked `allowedOperations`; this release
  makes that table finer-grained without a tool-level grant widening it.
- **A stale `policyRevision` cannot re-grant access.** `FeishuAuth.routes()`
  ignores a table whose revision is lower than the cached one and restarts the
  freshness window instead of adopting it. The check is in-process only; a
  restart begins from the server's table.
- **One run id per governed call.** The gate creates `run_<uuid>`, carries it
  through the policy check and `next()`, writes it to the `gate_decision` audit
  event, and passes it to the MCP child as `_meta.mmwRunId`; tool errors and
  stderr lines are suffixed with ` [runId]`.
- `tests/feishu-gate.test.mjs` — fail-closed, 15s write freshness, revocation,
  and revision-rollback assertions; the file now has 98 assertions.
- `src/gate/tool-map.ts` — `TOOL_NAMESPACE`, `TOOL_OWN_PREFIX` and
  `isMmwTool()`, so the plugin can tell its own tools from the host's.
- `tests/feishu-gate.test.mjs` — 31 further assertions: every standard tool
  passes the gate, another plugin's tools pass, an unknown mmw-tools tool is
  still denied, and a standard tool never reaches the policy check.
- `src/gate/workspace-guard.ts` — `isInsidePath()`, `shouldAllowWorkspace()`
  and `installWorkspaceGuard()`: a second `tools/pre-execute` listener,
  installed *before* the policy gate so a call from the wrong workspace is
  refused for the workspace reason rather than an auth round trip. The
  listener never inspects the host's tools — it returns them to `next()`
  untouched, which is the same rule the gate learned in this release.
- `workspaceGuard` config — `enabled` (default on), `allowPaths` (extra roots,
  **added** to the checkout path derived from `workingDir` /
  `~/.dsh/workspaces/<owner>/<name>`, never a replacement) and
  `onUnavailable` (`deny` by default; `allow` is an explicit fail-open for a
  host whose service support has been verified).
- `mmw_tools_status` is exempt from the workspace guard: it is the diagnostic
  surface that explains why the repository tools are refused outside the
  checkout.
- `repo_clone` may bootstrap the checkout from outside the root **only while
  the root has no `.git`**. Once a live checkout exists, the normal workspace
  rule applies again, so an unrelated workspace cannot clone over it.
- **Feishu token auto-refresh.** A watchdog checks every six hours and, when
  the plugin token is inside its last day, calls
  `POST /v1/session/refresh` to rotate it. The old token is revoked by the
  auth core, so the local record is replaced and the route cache is
  dropped. A rotation that lands while an older `routes()` request is in
  flight is detected by token identity and does not delete the replacement.
- `tests/workspace-guard.test.mjs` — 44 assertions: path containment,
  the pure decision (including the fail-closed default), the bootstrap
  exception and its `.git` boundary, the status exemption, the listener
  passing standard tools straight through, in- and out-of-checkout calls,
  `cd` in and back out, the plugin-context service fallback, a missing service
  (warned once, calls refused), a missing agent, `enabled: false`, and a host
  with no `tools/pre-execute`.

### Documentation

- The README states that a DSH **profile** is the unit of plugin scope (there
  is no per-workspace plugin scope), how to give the plugin a dedicated
  profile, and what `feishu.gateScope` does.
- The README gained **Scope of the tools: the workspace guard**, and its
  "Which profile to install into" section now separates what a dedicated
  profile buys (a session with no trace of the plugin) from what the guard
  guarantees (no effect outside the checkout).

## 0.10.0 — Feishu tool authorization gate

The plugin now enforces the Feishu role model at call time. The tool catalog is
tool-centric: a tool declares `roles` and `requiredPermissions`; there is no
role → permission table. `race-ops` is one atomic tool, and `pr_merge` keeps the
host confirmation as its final protection.

### Added

- `src/auth/feishu-auth.ts` — login start/poll, token file
  (`~/.dsh/dsh-mmw-tools-feishu.json`, 0600), status, route-table fetch/cache,
  and logout.
- `src/gate/tool-map.ts` + `src/gate/gate.ts` — `publicName → toolId` map and a
  single `tools/pre-execute` listener that runs the Feishu policy check before
  the existing `pr_merge` `ask`.
- `Settings → MMW Tools 授权` — a separate section for Feishu login so the
  GitHub and Feishu credentials are never confused.
- Loopback routes: `feishu/status`, `feishu/login/start`, `feishu/login/poll`,
  `feishu/logout`.
- `tests/feishu-gate.test.mjs` — 34 assertions covering the client, gate,
  contract map, denial precedence, and the merge prompt.

### Configuration

```yaml
feishu:
  enabled: true
  authServiceUrl: https://mmw-tools.mmw-team.icu
```

With the gate enabled, `mmw_tools_status` stays available; every other tool
requires a Feishu plugin token and a role that can consume its parent tool.
`pr_merge` is allowed by policy for `operator`/`admin`, then asks the operator.

## 0.9.3 — close the single-source-of-truth gaps

An audit of the tree found that the security/process facts were already
single-sourced, but four pairs of copies had no detector. All four now do.

### Fixed

- **The committed bundles are verified against the source.** CI rebuilt
  `lib/` and `mcp-server/dist/` and then ran the suites against those fresh
  files, so a source change that was never rebuilt passed everything while
  the repository kept the old artifacts — and a git install ships exactly
  those. The workflow now fails when the rebuild differs from the commit
  (tracked diff, plus ignored-but-new files).
- **Route paths have one definition.** `src/shared/api-paths.ts` is imported
  by `src/routes.ts` and `src/client/api.ts`; the client build inlines it.
  The two copies were previously tied together by nothing, so a renamed
  route would have 404'd every panel call without failing a test.
- **The plugin refuses a token signed for another repository.**
  `BrokerAuth` compares the broker's `repository` with its own binding and
  fails with `repo-mismatch` instead of letting the mismatch surface later
  as a bare 403. Covered by `tests/broker-auth.test.mjs` (11 assertions).
- **Version drift is checked.** `check:namespace` now requires the MCP
  package's `version` and `serverInfo.version` to match its
  `PLUGIN_VERSION` (10 checks, was 8).

### Removed

- `defaultScopes` and `oauthClientIdMasked`: dead since the broker replaced
  Device Flow — the schema, the status line and the tests still carried them.
  `cordis.patch.yml` no longer documents OAuth-App fields; it points at
  docs/AUTH-BROKER.md instead.

### Docs

- `AUTH-BROKER.md` `/health` example now matches the implementation
  (`allowListSize`, plus the fields that are actually returned).
- `T5-RUNBOOK.md` no longer hard-codes one developer's Windows paths.

## 0.9.2 — the approval loop is complete: preview, then merge

The intended operation loop is: edit `data.json` → open a PR → show the
operator the preview → merge once they approve. Two pieces were missing.

### Added

- `mcp-server/src/tools/pr-preview.ts` — `pr_preview` reads the hosting
  integration's check run and returns both `preview_url` (that exact commit)
  and `branch_preview_url` (the branch; the one to show a reviewer), plus
  check states and draft/merge state. Read-only. `wait_seconds` polls for
  the deployment, because the check appears 20–60 s after the push. Links
  are accepted only over HTTPS on `pages.dev`, so a compromised check cannot
  put an arbitrary URL in front of the operator.

### Changed

- `pr_merge` marks a draft ready before merging. The operator already
  approved "merge this PR" through the host prompt; making them leave the
  chat to click *Ready for review* added a step without adding a decision.
  Branch-prefix scope and `mergeStateStatus` are still enforced, and a
  just-transitioned PR gets a few seconds for GitHub to recompute.

### Fixed

- README said "no merge tool exists" and "does not merge PRs" — untrue
  since `pr_merge` landed — and still advertised Device Flow and the removed
  `engineer_oauth_*` tools. Corrected, including the token file names.

## 0.9.1 — an outsider can actually sign in

The broker treated `BROKER_ALLOW_MODE=org` and `BROKER_ALLOWED_USERS` as
mutually exclusive: in org mode the explicit list was never consulted, and
production ran org mode with an empty list. So the one capability the
broker exists to provide — letting someone **outside** `mmw-devs` operate
the repository, proving only their identity while the App installation
supplies the write — could not happen at all. An invited outsider failed
at the callback with `not-a-member-of-mmw-devs`.

`BROKER_ALLOWED_USERS` is now an additional grant in every mode:

```
deny list → refuse
allow list → admit (no GitHub call)
list mode → refuse
otherwise → org membership
```

`list` mode is unchanged: the list is the only grant there. Revocation is
still immediate on either path, because every installation-token request
re-checks the allowlist.

Operators: add an outsider's GitHub username to `BROKER_ALLOWED_USERS` in
`/opt/race-ops-broker/.env` and restart the service. `/health` now reports
`allowListSize` so the deploy is visible. Covered by four new assertions in
`broker/tests/core.test.mjs`, including the mint-time re-check.

## 0.9.0 — renamed to dsh-mmw-tools

The plugin was called `dsh-github-engineer` while it lives in the mmw-tools
repository and is deployed as one tool of that family. Name changed
throughout; nothing about what it does changed.

| Thing | Was | Now |
|---|---|---|
| npm / bundle name | `dsh-github-engineer` | `dsh-mmw-tools` |
| cordis plugin id | `github-engineer` | `mmw-tools` |
| MCP namespace | `mcp__github-engineer__` | `mcp__mmw-tools__` |
| Agent tools | `engineer_status` / `engineer_run` | `mmw_tools_status` / `mmw_tools_run` |
| Loopback routes | `/api/github-engineer/*` | `/api/mmw-tools/*` |
| MCP package | `dsh-github-engineer-mcp` | `dsh-mmw-tools-mcp` |
| Repo directory | `dsh-github-engineer/` | `dsh-mmw-tools/` |
| Settings panel | "GitHub Engineer" | "MMW Tools" |

### Fixed

- **The tarball now ships the MCP server.** `mcp-server/.gitignore`
  excludes `dist/`, and npm falls back to a directory's `.gitignore` when
  that directory has no `.npmignore`. A git or tarball install therefore
  contained `mcp-server/` with no compiled entry point: the plugin loaded,
  the panel appeared, and no `mcp__mmw-tools__*` tools existed. Added
  `mcp-server/.npmignore`; the pack checker now asserts it exists, that it
  keeps `dist/` packable, and it models npm's per-directory ignore rules
  instead of assuming the root rules reach into subdirectories.
- **The package is installable by someone else.** The shipped
  `cordis.patch.yml` pinned `workingDir` to the original developer's
  Windows path (`C:\Users\weunimix\...`), so a colleague's install would
  have written into a directory that does not exist on their machine. The
  plugin now derives it: `workingDir` config → `GHOST_WORKING_DIR` →
  `~/.dsh/workspaces/<repoBinding.owner>/<repoBinding.name>`. The old
  explicit value happens to equal the new default on this machine, so
  nothing changes locally.

### Breaking

- **Reinstall the plugin in every profile.** The package name and the
  cordis id both changed, so a `file:` / git dependency on the old name no
  longer resolves. Re-run `dsh plugin add` against the new path or git URL.
- **Sign in again.** The session file moved from
  `~/.dsh/dsh-github-engineer-session.json` to
  `~/.dsh/dsh-mmw-tools-session.json` (the installation-token and audit
  filenames moved too). The old file is deliberately not migrated: keeping
  a one-time dual-read path would outlive the rename and hide the state.
- Agent-side tool names changed, so any saved prompt referencing
  `engineer_run` must use `mmw_tools_run`.

`pnpm check` (typecheck, namespace consistency, all suites, pack contents)
is green on the rename. The namespace checker now pins the new expected
MCP package name.

## 0.8.1 — commit messages sized for the op-log, and a browser that never waits

A login could end in nginx's `504 Gateway Time-out` instead of a session.
The callback handler exchanged the code, read `/user`, and checked org
membership *before* answering the browser; those calls had no timeout, so
when the cross-border path to github.com stalled the handler outlived
nginx's 20s `proxy_read_timeout` and the user saw a 504. Reproduced from
outside the server on 2026-10-29: `/health` 121 ms, `/session/start` 200,
`/auth/github/start` 302 in 81 ms, callback **504 at 20.03 s**.

Separately, `repo_edit` refused the operation the target repository
requires: `COMMIT_MESSAGE_MAX_BYTES` was 500, while an op-log that declares
a **new top-level object** must spell out `from: null → to: { ... }` in
full. The reported message for one such object was 2179 bytes, so the only
ways through were to fabricate the log or to stop — the right answer was
neither. The cap is now 64 KiB, which covers any single top-level object in
`public/data.json` (the largest today is ~10 KB) and matches
`PR_BODY_MAX_BYTES`; the 72-character subject limit, which is what actually
keeps a message readable, is unchanged.

### Fixed

- `mcp-server/src/guard.ts` — `COMMIT_MESSAGE_MAX_BYTES` 500 → 64 KiB.
  `mcp-server/dist/**` is rebuilt in the same commit.
- `broker/server.mjs` — the callback gives GitHub 5 s, then answers with
  "正在确认身份" and lets the poller collect the result. The 5 s covers the
  ordinary case, so the page still names the account; a stalled GitHub
  can no longer produce a gateway error.
- `broker/core.mjs` — every GitHub call is bounded (`githubTimeoutMs`,
  8 s) and retried once on a network failure; a stalled connection now
  ends as `github-unreachable` instead of hanging.
- `broker/core.mjs` — a failed exchange used to leave the state
  `consumed`, which the poller reads as `pending`, so the panel waited out
  the full 5-minute TTL. The state is now terminal (`failed` → `denied` +
  reason) and the panel shows why.
- `broker/server.mjs` — a stale or replayed link answers 400 with an
  explanation instead of starting an exchange that cannot succeed.
- `broker/server.mjs` — the rate limiter used `req.socket.remoteAddress`,
  which is `127.0.0.1` for every request behind nginx, so all users shared
  one 60/min bucket. It now uses `X-Forwarded-For`, which nginx sets.

### Operational

- `/opt/race-ops-broker/.env` now routes egress through the host's mihomo
  HTTP listener (`NODE_USE_ENV_PROXY=1`, `HTTPS_PROXY=http://127.0.0.1:7890`).
  Direct cross-border connections were the source of the stall; the
  timeout handling above only turns a stall into a reportable error. Proven
  rather than assumed: point `HTTPS_PROXY` at a closed port and the same
  Node call fails `ECONNREFUSED`; the configured listener answers 200.
  See docs/AUTH-BROKER.md §9. Requires Node ≥ 24 for `NODE_USE_ENV_PROXY`
  (the host runs v24.22.1).

No nginx change is needed: the slow path is answered at ~5 s, inside the
existing 20 s read timeout.

## 0.8.0 — broker auth

Authentication is no longer performed by the plugin. It holds a 12-hour
broker session and exchanges it for a 1-hour installation token issued to
the GitHub App `race-ops-tool` (docs/AUTH-BROKER.md).

### Removed

- `src/auth/device-flow.ts` (362 lines) and `src/auth/token-store.ts`
  (166 lines), plus `tests/token-store.test.mjs` and
  `docs/OAUTH-FLOW.md`. The plugin no longer talks OAuth to GitHub at all,
  so keeping a second auth path would have meant two implementations of
  the same job.

### Added

- `src/auth/broker-auth.ts` — the single implementation. It exposes the
  method surface the routes and status tool were already written against
  (`begin` / `poll` / `refresh` / `clearAll` / `status` / `view`), so the
  swap did not need a schema migration.
- `src/auth/session-store.ts`, `src/auth/broker-client.ts` — session
  persistence and the broker contract, 66 assertions between them.
- `broker/` — the token broker: core (59 assertions), HTTP layer
  (42 assertions), deployment scripts.

### Notes

- The installation token is written to
  `~/.dsh/dsh-mmw-tools-installation.json` (0600) because the MCP
  child reads `accessToken` from `GHOST_TOKEN_FILE` on every call.
  Deliberate trade-off: the alternative is restarting the MCP bridge on
  every login and every hourly refresh. Follow-up: have the child ask the
  broker itself.
- `view()` still returns `accessTokenMasked` / `accessTokenExpiresAt`;
  under the broker these describe the session token. Renaming them is a
  schema migration and is deferred.

## 0.7.0 — real mounting

Everything below was found by installing the plugin into a real DSH
profile and running it against the real bound repository. None of it was
reachable by the offline suites, which stub the host context.

### Fixed

- **The plugin never activated.** `inject` listed `logger`, which the
  shipped web profile does not provide, so cordis left the entry
  `pending` forever: no tools, no routes, no panel, one line of boot
  warning. `inject` is now `["tools"]`, and the other services are
  reached through `ctx.get(name)` with bounded retries and a warning on
  timeout. (`optional`/`required` object form is not supported by this
  cordis: it reads the object's keys as service names.)
- **The panel never loaded with `link:` installs.** pnpm does not
  resolve a linked package's peer dependencies, so the browser module was
  listed in the boot payload and then never served. Docs now use
  `file:`.
- **The panel registered nothing, silently.** `apply()` demanded a React
  runtime from `opts.runtime` or `ctx.__mmwToolsRuntime`; the DSH
  client loader passes neither, so it threw, and the `catch` downgraded
  that to a `console.warn`. The result was a settings entry that showed
  the plugin's name and no controls. React comes from the bundle wrapper
  (`require("react")`) and is in scope — it is now used directly, and a
  registration failure throws instead of hiding.
- **The access token was written to `.git/config`.** `git clone` stores
  the credentialed URL as `origin`. `repo_clone` now resets it
  immediately; `pr_create` pushes to an explicit URL and no longer uses
  `-u`.
- **Every npm-based preflight and bootstrap failed on Windows** with
  `spawn npm ENOENT`: `npm` is `npm.cmd` and `execFile` ignores
  `PATHEXT`. Preflight now runs through the shell on Windows, using the
  string form of `exec` to avoid DEP0190.

### Added

- `repoBinding.bootstrap` — one-time setup (e.g. `npm ci`) before the
  first edit, because a fresh clone has no devDependencies and every
  commit was refused by its own pre-flight.
- `mcpBindingEnv()` — the host now actually passes the binding and the
  token-store path to the MCP child. Before this the child saw an empty
  working directory and no repository.
- `scripts/t5-readonly.mjs` / `scripts/t5-write.mjs` — the real-repo
  check, repeatable.

### Verified

- Live profile: `/api/mmw-tools/status` → 200 with the
  secret-free JSON; unknown paths → 404; the client bundle is served and
  registers `settings.section`.
- Real repo, read path 19/19; write path 8/8 (bootstrap, preflight,
  commit, draft PR #16, verified with `gh`, then closed).


All notable changes to this plugin are documented here.

The plugin follows a `0.x` line: the surface may change between minor
versions until the first stable release. Every entry below names the
increment it shipped as, so a reader can map a version to the design
documents under [`docs/`](docs/).

## [0.6.0] — 2026-10-23 · increment 5: audit + safety rails

### Added

- `src/util/audit.ts` — append-only JSONL audit trail at
  `~/.dsh/dsh-mmw-tools-audit.jsonl` (mode 0600, 1 MiB
  rotation to `.1`).
  - `createAuditLogger()` records `mmw_tools_run_start`,
    `mmw_tools_run_created`, and `refused` events.
  - `redactDeep()` walks objects and arrays (depth ≤ 8) so a caller
    cannot leak a token into the log even by accident.
  - `createRedactingLogger()` wraps a `ctx.logger`-shaped object and
    redacts every message on the way out.
  - Write failures never throw: one warning through `ctx.logger`, then
    the logger goes silent so the plugin keeps working.
- `tests/audit.test.mjs` — 29 cases (path resolution, deep
  redaction, rotation, failure handling, redacting logger).
- `docs/INCREMENT-5-DESIGN.md` — what is audited, what is
  deliberately not, and why.

### Changed

- `mmw_tools_run` now records a start event (request **byte length**
  only — never the request text), an outcome event, and a refusal
  event carrying the typed error code.

## [0.5.0] — 2026-10-19 · increment 4: `mmw_tools_run` bootstrap wrapper

### Added

- `src/agent/mmw-tools-run.ts` — prepares a project context for the
  DSH agent: reads `AGENTS.md` (4 KiB cap) and `README.md` (2 KiB cap),
  computes a `content/<date>-<slug>` branch suggestion, and returns a
  plain-text operating guide covering allowlist, denylist, branch
  prefix, preflight command, tool inventory, workflow, and hard rules.
- `src/util/redaction.ts` — host-side `detectTokens` / `redactTokens` /
  `assertNoTokens` / `assertInsideRepo`. Duplicated from the MCP
  server because the two live in separate packages; both copies are
  kept in sync.
- `tests/mmw-tools-run.test.mjs` — 37 cases.
- `docs/INCREMENT-4-CHECKLIST.md` — the input/output contract, the
  scope correction (plugins do not drive the LLM), and the guards.

### Changed

- `mmw_tools_run` registered as a sixth high-level agent tool.
- `BundleConfig` gained `workingDir` (falls back to
  `GHOST_WORKING_DIR`).

### Fixed

- **Token blacklist missed `Bearer <token>`** — the v0.4.0 patterns
  only matched `key=value` and `key: value`, so an
  `Authorization: Bearer ghp_…` header passed straight through
  redaction. Added a whitespace-separated pattern to both copies.
  This was a real leak in v0.4.0.

## [0.4.0] — 2026-10-17 · increment 3: real MCP tools

### Added

- Eight MCP tools under `mcp-server/src/tools/`: `repo_status`,
  `repo_clone`, `repo_pull`, `repo_read`, `repo_search`, `repo_edit`,
  `pr_create`, `pr_list`.
- `mcp-server/src/guard.ts` — cross-cutting guards applied before any
  I/O: path traversal + symlink escape, allowlist/denylist with
  deny-over-allow precedence, branch-prefix validation, token-shaped
  string detection, preflight runner (via `execFile`, no shell), and
  size limits.
- `repo_edit` is a nine-step state machine (validate → checkout →
  atomic per-edit writes → preflight → stage → commit) that rolls the
  working tree back with `git checkout --` on any post-edit failure.
- `tests/guard.test.mjs` (44 cases) and
  `tests/tools-list-schema.test.mjs` (11 cases).
- `docs/INCREMENT-3-CHECKLIST.md` and
  `docs/INCREMENT-3-DESIGN.md`.

## [0.3.0] — 2026-10-16 · increment 2: settings web panel

### Added

- `src/client/api.ts`, `src/client/index.js`, and
  `scripts/build-client.mjs` — a React panel registered into
  `settings.section` through the DSH web `__ModuleLoader__` factory
  contract, with **Connect GitHub / Refresh / Revoke / I already
  authorized** actions.
- `tests/client-bundle.test.mjs` — 16 shape checks against the built
  `lib/client.js`.
- `docs/INCREMENT-2-VERIFICATION.md` — an audit of the four build
  decisions against DSH's own source rather than against another
  plugin's output.

### Notes

- The client bundle is assembled by a hand-rolled ~80-line script
  rather than `tsdown`: tsdown 0.22.x and 0.23.x both fail ESM
  resolution under Node 24 + pnpm, and `child_process.spawn` is
  blocked in the development sandbox, so no bundler could run.
  The output is byte-shape-compatible with the `__ModuleLoader__`
  contract.

## [0.2.0] — 2026-10-16 · increment 1: OAuth device flow

### Added

- `src/auth/token-store.ts` — `~/.dsh/dsh-mmw-tools.json`
  (mode 0600), secret-masking `view()`, atomic `save()`.
- `src/auth/device-flow.ts` — RFC 8628 device authorization grant:
  `begin()` → `poll()` → `refresh()`, with `no_token` /
  `device_pending` / `authorized` / `reauth_needed` states.
- `src/routes.ts` — five loopback-only HTTP routes
  (`status`, `oauth/start`, `oauth/finish`, `oauth/refresh`,
  `revoke`), rejecting non-loopback peers, wrong methods, and
  malformed JSON bodies.
- Four OAuth agent tools plus a 60-second refresh watchdog.
- `tests/token-store.test.mjs` — 25 cases.
- `docs/OAUTH-FLOW.md` — the end-user guide.

## [0.1.0] — 2026-10-16 · skeleton

### Added

- DSH bundle manifest, `cordis.patch.yml`, MCP stdio child with a
  single `echo` probe tool, and the namespace-consistency check
  (`scripts/check-namespace-consistency.mjs`) that keeps the plugin id
  in sync across the cordis patch, both `package.json` files, both
  `const.ts` files, and the built client bundle.
- `tests/bundle-apply.test.mjs` and `tests/routes-integration.test.mjs`
  arrived slightly later, in the end-to-end verification pass before
  increment 4.
