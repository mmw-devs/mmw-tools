import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { statfs } from "node:fs/promises";

import { GithubRefusedError } from "../guard.js";
import { brokerReadBundle, brokerReadEnabled } from "../broker-read.js";

const execFileAsync = promisify(execFile);

export interface RepoCloneInput {
  force?: boolean;
}

export interface RepoCloneOutput {
  cloned_to: string;
  branch: string;
}

export interface RepoCloneConfig {
  workingDir: string;
  repoUrl: string;
  baseBranch: string;
  githubToken: string | null;
  brokerUrl?: string;
  writeAuthFile?: string;
  repoOwner?: string;
  repoName?: string;
}

const MIN_FREE_BYTES = 100 * 1024 * 1024;

export async function repoClone(
  input: RepoCloneInput,
  cfg: RepoCloneConfig
): Promise<RepoCloneOutput> {
  const alreadyInitialized = existsSync(path.join(cfg.workingDir, ".git"));

  if (alreadyInitialized && input.force !== true) {
    throw new GithubRefusedError(
      "already-initialized",
      `working_dir ${cfg.workingDir} already has a .git directory. Pass force=true to re-clone (will wipe existing contents)`
    );
  }

  if (alreadyInitialized && input.force === true) {
    rmSync(cfg.workingDir, { recursive: true, force: true });
  }

  try {
    const fsInfo = await statfs(cfg.workingDir);
    if (fsInfo.bavail * fsInfo.bsize < MIN_FREE_BYTES) {
      throw new GithubRefusedError(
        "disk-space-low",
        `working_dir has < ${MIN_FREE_BYTES} bytes free`
      );
    }
  } catch (err) {
    if (err instanceof GithubRefusedError) throw err;
  }

  mkdirSync(cfg.workingDir, { recursive: true });

  if (brokerReadEnabled({ brokerUrl: cfg.brokerUrl ?? "", writeAuthFile: cfg.writeAuthFile ?? "" })) {
    return cloneThroughBroker(cfg);
  }

  const args = [
    "clone",
    "--depth",
    "1",
    "--branch",
    cfg.baseBranch,
    "--single-branch",
    rewriteUrl(cfg.repoUrl, cfg.githubToken),
    cfg.workingDir,
  ];

  try {
    await execFileAsync("git", args, {
      cwd: path.dirname(cfg.workingDir),
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: string | number;
    };
    throw new GithubRefusedError(
      "clone-failed",
      `git clone failed: ${e.stderr ?? e.message ?? String(e)}`
    );
  }

  if (cfg.githubToken && rewriteUrl(cfg.repoUrl, cfg.githubToken) !== cfg.repoUrl) {
    try {
      await execFileAsync("git", ["remote", "set-url", "origin", cfg.repoUrl], {
        cwd: cfg.workingDir,
        timeout: 15_000,
      });
    } catch (err) {
      throw new GithubRefusedError(
        "clone-cleanup-failed",
        `cloned, but could not remove credentials from .git/config: ${
          (err as Error).message
        }. Delete ${cfg.workingDir} and clone again.`
      );
    }
  }

  return { cloned_to: cfg.workingDir, branch: cfg.baseBranch };
}

async function cloneThroughBroker(cfg: RepoCloneConfig): Promise<RepoCloneOutput> {
  const owner = cfg.repoOwner ?? "";
  const name = cfg.repoName ?? "";
  if (!owner || !name) {
    throw new GithubRefusedError("repo-missing", "broker read proxy needs owner/name");
  }
  const tmp = mkdtempSync(path.join(tmpdir(), "mmw-read-bundle-"));
  const bundle = path.join(tmp, "repo.bundle");
  try {
    await brokerReadBundle(
      { brokerUrl: cfg.brokerUrl ?? "", writeAuthFile: cfg.writeAuthFile ?? "" },
      "/v1/read/bundle",
      { repo: `${owner}/${name}`, ref: cfg.baseBranch },
      bundle
    );
    await execFileAsync(
      "git",
      ["clone", "--branch", cfg.baseBranch, "--single-branch", bundle, cfg.workingDir],
      {
        cwd: path.dirname(cfg.workingDir),
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
      }
    );
    try {
      await execFileAsync("git", ["remote", "set-url", "origin", cfg.repoUrl], {
        cwd: cfg.workingDir,
        timeout: 15_000,
      });
    } catch (err) {
      throw new GithubRefusedError(
        "clone-cleanup-failed",
        `cloned, but could not set the clean origin: ${(err as Error).message}`
      );
    }
    return { cloned_to: cfg.workingDir, branch: cfg.baseBranch };
  } catch (err) {
    if (err instanceof GithubRefusedError) throw err;
    throw new GithubRefusedError(
      "clone-failed",
      `clone from broker bundle failed: ${(err as Error).message ?? String(err)}`
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function rewriteUrl(url: string, token: string | null): string {
  if (!token) return url;
  if (!url.startsWith("https://github.com/")) return url;
  return url.replace("https://", `https://x-access-token:${token}@`);
}
