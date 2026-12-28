/**
 * Single source of truth for core defaults and identifiers.
 *
 * Platform adapters import defaults from here instead of duplicating hostnames,
 * namespaces, or denylist copies across packages.
 */
export const CORE_VERSION = "0.10.0";
export const PLUGIN_ID = "mmw-tools";
export const DEFAULT_BROKER_URL = "https://race-ops-broker.mmw-team.icu";
export const DEFAULT_AUTH_SERVICE_URL = "https://mmw-tools.mmw-team.icu";

export const DEFAULT_DATA_DIR_NAME = ".mmw-tools";
export const DSH_LEGACY_DATA_DIR_NAME = ".dsh";

/** MCP namespace prefix and local tool prefix per docs/TOOL-NAMING.md. */
export const TOOL_NAMESPACE = "mcp__mmw-tools__";
export const TOOL_OWN_PREFIX = "mmw_tools_";

export const DEFAULT_DENYLIST: readonly string[] = [
  ".github/workflows/**",
  "schema/**",
  "scripts/**",
  "constants.js",
  "AGENTS.md",
  "README.md",
  ".pi/**",
  "dist/**",
];
