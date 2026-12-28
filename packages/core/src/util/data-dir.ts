/**
 * Shared state directory resolution for mmw-tools.
 *
 * Precedence:
 *   1. explicit `opts.dataDir`
 *   2. `process.env.MMW_TOOLS_DATA_DIR` (must be absolute when set)
 *   3. `path.join(homedir(), opts.defaultDirName ?? DEFAULT_DATA_DIR_NAME)`
 *
 * DSH passes `defaultDirName: ".dsh"` to preserve its historical storage path;
 * standalone runtimes (Codex, Antigravity, CLI) default to `.mmw-tools` or an
 * explicit isolated directory via `MMW_TOOLS_DATA_DIR`.
 */
import { homedir } from "node:os";
import path from "node:path";

import { DEFAULT_DATA_DIR_NAME } from "../constants.js";

export interface ResolveDataDirOptions {
  dataDir?: string;
  defaultDirName?: string;
}

export function resolveDataDir(opts: ResolveDataDirOptions = {}): string {
  const configured =
    opts.dataDir !== undefined && opts.dataDir !== ""
      ? opts.dataDir
      : process.env.MMW_TOOLS_DATA_DIR;
  if (configured === undefined || configured === "") {
    return path.join(homedir(), opts.defaultDirName ?? DEFAULT_DATA_DIR_NAME);
  }
  if (!path.isAbsolute(configured)) {
    throw new Error("MMW_TOOLS_DATA_DIR must be an absolute directory");
  }
  return path.normalize(configured);
}
