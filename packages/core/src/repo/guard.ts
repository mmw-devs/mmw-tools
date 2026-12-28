/**
 * Hard guards run before repository/PR tool I/O.
 *
 * Token detection/redaction is imported from `../util/redaction.js` so the
 * regex blacklist exists in exactly one place.
 */
import { exec, execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { realpath, stat } from "node:fs/promises";

import { detectTokens, redactTokens } from "../util/redaction.js";

export { detectTokens, redactTokens };

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);

/** Thrown by every guard and tool refusal. */
export class GithubRefusedError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "GithubRefusedError";
    this.code = code;
  }
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
}

export async function assertSafeRepoPath(
  input: string,
  repoRoot: string
): Promise<string> {
  if (typeof input !== "string") {
    throw new GithubRefusedError("path-not-string", `path must be a string, got ${typeof input}`);
  }
  if (input.length === 0) {
    throw new GithubRefusedError("path-empty", "path must be non-empty");
  }
  if (input.includes("\0")) {
    throw new GithubRefusedError("path-null-byte", "path must not contain NUL bytes");
  }
  if (path.isAbsolute(input)) {
    throw new GithubRefusedError("path-absolute", `path must be relative, got ${input}`);
  }

  const absolute = path.resolve(repoRoot, input);
  if (!isInsideRoot(repoRoot, absolute)) {
    throw new GithubRefusedError(
      "path-traversal",
      `path ${JSON.stringify(input)} resolves to ${absolute} which is outside repo root`
    );
  }

  try {
    const real = await realpath(absolute);
    const realRoot = await realpath(repoRoot).catch(() => repoRoot);
    if (!isInsideRoot(realRoot, real)) {
      throw new GithubRefusedError(
        "path-symlink-escape",
        `path ${JSON.stringify(input)} is a symlink escaping repo root: ${real}`
      );
    }
  } catch (err) {
    if (err instanceof GithubRefusedError) throw err;
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      const parent = path.dirname(absolute);
      try {
        const parentStat = await stat(parent);
        if (!parentStat.isDirectory()) {
          throw new GithubRefusedError(
            "path-parent-not-dir",
            `parent of ${JSON.stringify(input)} is not a directory`
          );
        }
      } catch (e2) {
        if (e2 instanceof GithubRefusedError) throw e2;
        if ((e2 as NodeJS.ErrnoException).code === "ENOENT") {
          return absolute;
        }
        throw e2;
      }
    } else {
      throw err;
    }
  }

  return absolute;
}

interface AllowDenylistConfig {
  allowlistPaths: string[];
  denylistPaths: string[];
}

export function matchGlob(pattern: string, targetPath: string): boolean {
  const norm = (s: string): string => s.replace(/\\/g, "/").replace(/^\.\//, "");
  return globToRegex(norm(pattern)).test(norm(targetPath));
}

function globToRegex(pattern: string): RegExp {
  const segs = pattern.split("/");
  const parts: string[] = [];
  let leadingDoubleStar = false;

  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (seg === "**") {
      if (i === 0) leadingDoubleStar = true;
      else parts.push(".*");
    } else {
      parts.push(escapeForRegex(seg).replace(/\*/g, "[^/]*").replace(/\?/g, "."));
    }
  }

  let body: string;
  if (leadingDoubleStar && parts.length === 0) {
    body = ".*";
  } else if (leadingDoubleStar) {
    body = "(?:.*/)?" + parts.slice(1).join("/");
  } else {
    body = parts.join("/");
  }

  return new RegExp("^" + body + "$");
}

function escapeForRegex(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function foldCase(value: string): string {
  return process.platform === "win32" || process.platform === "darwin"
    ? value.toLowerCase()
    : value;
}

export function assertAllowlisted(
  targetPath: string,
  cfg: AllowDenylistConfig
): true {
  const posixPath = targetPath.replace(/\\/g, "/");
  const deniedSubject = foldCase(posixPath);

  for (const deny of cfg.denylistPaths) {
    if (matchGlob(foldCase(deny), deniedSubject)) {
      throw new GithubRefusedError(
        "denylisted",
        `path ${JSON.stringify(targetPath)} is in denylist (matches ${JSON.stringify(deny)})`
      );
    }
  }

  if (cfg.allowlistPaths.length === 0) {
    throw new GithubRefusedError(
      "no-allowlist",
      "allowlist is empty: no paths are writable"
    );
  }

  let allowed = false;
  for (const allow of cfg.allowlistPaths) {
    if (matchGlob(allow, posixPath)) {
      allowed = true;
      break;
    }
  }
  if (!allowed) {
    throw new GithubRefusedError(
      "not-allowlisted",
      `path ${JSON.stringify(targetPath)} is not in allowlist`
    );
  }

  return true;
}

const BRANCH_NAME_RE = /^[A-Za-z0-9._/-]+$/;
const BRANCH_REF_PREFIX_RE = /^(refs\/|HEAD$)/;

export interface BranchGuardConfig {
  prefix: string;
  baseBranch: string;
}

export function assertBranchPrefix(
  branch: string,
  cfg: BranchGuardConfig
): string {
  if (!branch || typeof branch !== "string") {
    throw new GithubRefusedError("branch-empty", "branch name required");
  }
  if (BRANCH_REF_PREFIX_RE.test(branch)) {
    throw new GithubRefusedError(
      "branch-ref-prefix",
      `branch ${JSON.stringify(branch)} starts with refs/ or is HEAD`
    );
  }
  if (!BRANCH_NAME_RE.test(branch)) {
    throw new GithubRefusedError(
      "branch-chars",
      `branch ${JSON.stringify(branch)} contains forbidden characters (allowed: A-Z a-z 0-9 . _ / -)`
    );
  }
  if (branch.includes("..")) {
    throw new GithubRefusedError(
      "branch-double-dot",
      `branch ${JSON.stringify(branch)} contains '..'`
    );
  }
  if (branch === cfg.baseBranch) {
    throw new GithubRefusedError(
      "branch-is-base",
      `branch ${JSON.stringify(branch)} equals base branch ${JSON.stringify(cfg.baseBranch)}; refusing to commit on base`
    );
  }
  if (branch.startsWith(cfg.baseBranch + "/") || branch.startsWith(cfg.baseBranch)) {
    throw new GithubRefusedError(
      "branch-is-base-subpath",
      `branch ${JSON.stringify(branch)} is nested under base branch`
    );
  }
  if (!branch.startsWith(cfg.prefix)) {
    throw new GithubRefusedError(
      "branch-prefix-mismatch",
      `branch ${JSON.stringify(branch)} does not start with required prefix ${JSON.stringify(cfg.prefix)}`
    );
  }
  return branch;
}

export function assertNoTokens(s: string, fieldName: string): true {
  const hits = detectTokens(s);
  if (hits.length > 0) {
    throw new GithubRefusedError(
      "token-in-string",
      `${fieldName} contains token-shaped substrings: ${hits
        .slice(0, 3)
        .map((h) => JSON.stringify(h))
        .join(", ")}${hits.length > 3 ? ` (+${hits.length - 3} more)` : ""}`
    );
  }
  return true;
}

export async function runPreflight(opts: {
  cmd: string;
  cwd: string;
  timeoutSeconds: number;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const parts = opts.cmd.trim().split(/\s+/);
  if (parts.length === 0 || parts[0] === "") {
    throw new GithubRefusedError("preflight-cmd-empty", "preflight cmd is empty");
  }
  if (process.platform === "win32") {
    try {
      const { stdout, stderr } = await execAsync(opts.cmd, {
        cwd: opts.cwd,
        timeout: opts.timeoutSeconds * 1000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
      return { exitCode: 0, stdout, stderr };
    } catch (err) {
      const e = err as NodeJS.ErrnoException & {
        stdout?: string;
        stderr?: string;
        code?: string | number;
      };
      if (typeof e.code === "number") {
        return { exitCode: e.code, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
      }
      throw new GithubRefusedError(
        "preflight-spawn-failed",
        `preflight ${JSON.stringify(opts.cmd)} failed to spawn: ${e.message}`
      );
    }
  }
  try {
    const { stdout, stderr } = await execFileAsync(parts[0], parts.slice(1), {
      cwd: opts.cwd,
      timeout: opts.timeoutSeconds * 1000,
      maxBuffer: 1024 * 1024,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: string | number;
    };
    if (typeof e.code === "number") {
      return {
        exitCode: e.code,
        stdout: e.stdout ?? "",
        stderr: e.stderr ?? "",
      };
    }
    throw new GithubRefusedError(
      "preflight-spawn-failed",
      `preflight ${JSON.stringify(opts.cmd)} failed to spawn: ${e.message ?? String(e)}`
    );
  }
}

export const LIMITS = {
  READ_MAX_BYTES: 100 * 1024,
  READ_HARD_CAP_BYTES: 500 * 1024,
  EDIT_CONTENT_MAX_BYTES: 100 * 1024,
  COMMIT_MESSAGE_MAX_BYTES: 64 * 1024,
  COMMIT_MESSAGE_SUBJECT_MAX_CHARS: 72,
  PR_TITLE_MAX_BYTES: 200,
  PR_BODY_MAX_BYTES: 65 * 1024,
  EDITS_PER_COMMIT_MAX: 5,
  SEARCH_RESULTS_DEFAULT: 50,
  SEARCH_RESULTS_HARD_CAP: 200,
} as const;

export function assertWithinLimit(value: string, limit: number, fieldName: string): true {
  if (Buffer.byteLength(value, "utf8") > limit) {
    throw new GithubRefusedError(
      "size-limit",
      `${fieldName} exceeds ${limit} bytes (got ${Buffer.byteLength(value, "utf8")})`
    );
  }
  return true;
}
