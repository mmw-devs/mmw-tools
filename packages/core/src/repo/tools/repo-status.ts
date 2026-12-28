import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function redactRemoteUrl(url: string): string {
  return url.replace(/\/\/[^/@\s]+@/, "//");
}

export interface RepoStatusInput {}

export interface RepoStatusOutput {
  cloned: boolean;
  current_branch: string | null;
  dirty: boolean;
  last_commit_sha: string | null;
  uncommitted_files: string[];
  remote_url: string | null;
}

export async function repoStatus(
  _input: RepoStatusInput,
  cfg?: { workingDir?: string }
): Promise<RepoStatusOutput> {
  const workingDir = cfg?.workingDir ?? process.env.GHOST_WORKING_DIR ?? "";
  if (!workingDir) {
    return {
      cloned: false,
      current_branch: null,
      dirty: false,
      last_commit_sha: null,
      uncommitted_files: [],
      remote_url: null,
    };
  }

  try {
    const branchR = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: workingDir,
    });
    const branch = branchR.stdout.trim() || null;

    const dirtyR = await execFileAsync("git", ["status", "--porcelain"], {
      cwd: workingDir,
    });
    const uncommitted = dirtyR.stdout
      .split("\n")
      .map((line) => line.replace(/^[ MADU?!]{2} ?/, "").replace(/"$/, "").trim())
      .filter((line) => line.length > 0);

    const headR = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: workingDir,
    });
    const head = headR.stdout.trim() || null;

    let remote: string | null = null;
    try {
      const remoteR = await execFileAsync("git", ["remote", "get-url", "origin"], {
        cwd: workingDir,
      });
      remote = redactRemoteUrl(remoteR.stdout.trim()) || null;
    } catch {
      remote = null;
    }

    return {
      cloned: true,
      current_branch: branch,
      dirty: uncommitted.length > 0,
      last_commit_sha: head,
      uncommitted_files: uncommitted,
      remote_url: remote,
    };
  } catch {
    return {
      cloned: false,
      current_branch: null,
      dirty: false,
      last_commit_sha: null,
      uncommitted_files: [],
      remote_url: null,
    };
  }
}
