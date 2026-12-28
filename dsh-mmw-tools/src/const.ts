/**
 * DSH adapter identifiers and legacy storage defaults.
 */
import {
  DSH_LEGACY_DATA_DIR_NAME,
  PLUGIN_ID,
  TOOL_NAMESPACE,
  resolveDataDir,
} from "@mmw-devs/mmw-tools-core";

export { PLUGIN_ID };
export const PLUGIN_DISPLAY_NAME = "dsh-mmw-tools";
export const PLUGIN_NAMESPACE = TOOL_NAMESPACE;
export const WORKING_DIR_SUFFIX = "workspaces";
export const CORDIS_INJECT = ["tools"];
export const SYSTEM_PROMPT_SECTION_ORDER = 210;

/**
 * DSH keeps its historical `~/.dsh` storage location unless
 * `MMW_TOOLS_DATA_DIR` explicitly overrides it.
 */
export function dshDataDir(): string {
  return resolveDataDir({ defaultDirName: DSH_LEGACY_DATA_DIR_NAME });
}
