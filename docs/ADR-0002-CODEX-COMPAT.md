# ADR-0002: Codex host adapter for mmw-tools

Status: target design

## Decision

Add a targeted, local MCP host for the existing mmw-tools plugin. Codex owns
reasoning and calls the exported tools directly. The adapter loads the existing
`apply(ctx, config)` entry and supplies the subset of DSH host services that this
plugin uses. It does not run a second agent or a second model.

The adapter belongs under `dsh-mmw-tools/codex/`. The DSH entry, tool contract,
Feishu authorization service and broker remain the shared implementation.

## Execution boundary

The host translates tool definitions and results to MCP and preserves the
workspace-before-policy waterfall. It creates its own session identity and
uses an explicit workspace directory; model arguments and request metadata do
not select an authorization identity. A process is bound to one workspace and
one repository choice. Start a fresh instance for another workspace or choice.

The Feishu gate is mandatory in the Codex adapter. Unknown host services or
unsupported permission decisions must refuse execution. Merge and close need a
real client confirmation; clients without a supported confirmation capability
must receive a refusal. Confirmation never grants a role or replaces the
broker's repository, ownership, PR-head and contract checks.

Codex writes must use the broker. A missing broker URL or write credential must
refuse at the MCP child rather than fall back to local git/gh credentials.
Credentials, registry caches and audit files use a separate configurable data
directory, retaining the DSH defaults for ordinary DSH installations.

## Installation and sign-in

Distribute the existing skills and an onboarding entry through a local Codex
marketplace. An installer records absolute runtime and workspace paths for the
local MCP process, so installation does not depend on undocumented plugin-root
variable expansion. Preserve existing Codex configuration.

Expose the existing loopback sign-in routes through a local browser page. The
page is for the operator; tokens are not MCP tool results. Protect local writes
against cross-origin requests. Log on stderr while MCP owns stdout.

## Alternatives considered

- Rewrite the business operations for Codex: rejected because it would duplicate
  the authorization and repository rules.
- Connect Codex directly to the existing MCP child: rejected because the child
  expects its host to enforce the workspace, session and Feishu gates.
- Delegate to a DSH agent through a task bridge: rejected for this requirement;
  Codex must call plugin tools without another agent's model invocation.
- Emulate every DSH API: deferred. The initial adapter supports only the API
  subset exercised by this plugin and rejects unsupported behavior.

## Verification and outstanding work

Before shipping, exercise the real stdio handshake and calls, schema validation,
workspace and repository isolation, expired or revoked authorization, broker
failure, confirmation rejection and acceptance, and process cleanup. Existing
DSH and MCP suites must keep passing on the repository's CI platforms.

This decision was recorded before implementation. General DSH plugin
compatibility and an embedded DSH Settings UI are outside this decision.

## Implementation record: 2026-12-02

The targeted implementation is under
[`dsh-mmw-tools/codex`](../dsh-mmw-tools/codex/README.md). It reuses the original
plugin and child, preserves full child input schemas, maps the host waterfall
and real MCP form confirmation, isolates state and requires broker writes.
The local marketplace distributes its setup and operating skills. Registration
is a separate explicit-workspace operation; no business workspace is selected
by installing the package.

Local fixture verification is part of `pnpm test:codex`; the ordinary DSH and
MCP checks remain required. A production Feishu login and real GitHub mutation
are not established by local fixture tests and have not been performed here.
General plugin compatibility and the DSH Settings UI remain unimplemented.
