/**
 * WorkspacePort for standalone MCP runtimes.
 *
 * Resolution priority:
 *   1. explicit `fixedWorkspace` (--workspace flag, must be absolute)
 *   2. first local `file://` root advertised by the MCP client via `roots/list`
 *   3. optional `fallbackCwd` (if omitted, returns undefined -> fail closed)
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { WorkspacePort } from "@mmw-devs/mmw-tools-core";

export interface McpWorkspacePortOptions {
  fixedWorkspace?: string;
  fallbackCwd?: string;
}

export class McpWorkspacePort implements WorkspacePort {
  private readonly fixedRoot: string | undefined;
  private readonly fallbackCwd: string | undefined;
  private roots: string[] = [];

  constructor(opts: McpWorkspacePortOptions = {}) {
    if (opts.fixedWorkspace !== undefined && opts.fixedWorkspace !== "") {
      if (!path.isAbsolute(opts.fixedWorkspace)) {
        throw new Error("fixedWorkspace must be an absolute path");
      }
      this.fixedRoot = path.resolve(opts.fixedWorkspace);
    }
    if (opts.fallbackCwd !== undefined && opts.fallbackCwd !== "") {
      this.fallbackCwd = path.resolve(opts.fallbackCwd);
    }
  }

  get isFixed(): boolean {
    return this.fixedRoot !== undefined;
  }

  setRoots(uris: readonly string[]): void {
    if (this.fixedRoot !== undefined) return;
    const resolved: string[] = [];
    for (const uri of uris) {
      if (typeof uri !== "string" || !uri.startsWith("file://")) continue;
      try {
        resolved.push(path.resolve(fileURLToPath(uri)));
      } catch {
        /* ignore malformed URI */
      }
    }
    this.roots = resolved;
  }

  getWorkingDirectory(_sessionId: string): string | undefined {
    if (this.fixedRoot !== undefined) return this.fixedRoot;
    if (this.roots.length > 0) return this.roots[0];
    return this.fallbackCwd;
  }
}
