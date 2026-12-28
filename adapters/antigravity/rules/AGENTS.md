# MMW Tools Operating Rules

- Before calling business tools, check `mmw_tools_status` to confirm Feishu sign-in and workspace mode, then bind one repository with `select_repo`.
- Follow the bundled `race-ops-ops` skill and the target repository's own `AGENTS.md` rules. Do not duplicate or relax repository allowlists, denylists, branch prefixes, or preflight checks.
- Respect workspace refusals (`unmanaged`, `mismatch`, `unknown`) and stop to ask the user (for global Antigravity installs, guide them to set `--workspace` in the plugin's `mcp_config.json`) instead of bypassing `mmw-tools` boundaries.
- Never ask users to paste tokens, and never read, print, or commit credential files.
- When an operation returns `[mmw_confirmation_required]` with a loopback browser confirmation URL, share that exact URL with the user and wait until they confirm before retrying the identical call.
- Authoritative tool contracts, roles, and error codes live in the `mmw-tools` repository (`contracts/`).
