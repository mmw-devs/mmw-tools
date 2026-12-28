import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";

import {
  assertSafeRepoPath,
  assertAllowlisted,
  assertBranchPrefix,
  assertWithinLimit,
  assertNoTokens,
  runPreflight,
  GithubRefusedError,
  LIMITS,
} from "../guard.js";
import { brokerWrite, brokerWriteEnabled } from "../broker-write.js";
import { brokerRead, brokerReadEnabled } from "../broker-read.js";

const execFileAsync = promisify(execFile);

export type EditMode = "replace" | "insert" | "patch";

export interface Edit {
  path: string;
  mode: EditMode;
  find?: string;
  replace?: string;
  content?: string;
  patch?: string;
}

export interface RepoEditInput {
  branch: string;
  edits: Edit[];
  commit_message: string;
}

export interface RepoEditOutput {
  branch: string;
  new_commit_sha: string;
  files_changed: string[];
  preflight: { ran: boolean; exit_code: number; stdout: string; stderr: string };
  bootstrap: { ran: boolean; exit_code: number; stderr: string };
}

export interface RepoEditConfig {
  repo?: string;
  workingDir: string;
  allowlistPaths: string[];
  denylistPaths: string[];
  branchPrefix: string;
  baseBranch: string;
  preflight: { cmd: string; timeoutSeconds: number };
  bootstrap?: { cmd: string; whenMissing: string; timeoutSeconds: number };
  brokerUrl?: string;
  writeAuthFile?: string;
  requireBrokerWrites?: boolean;
  repoOwner?: string;
  repoName?: string;
  githubToken?: string | null;
}

export async function repoEdit(
  input: RepoEditInput,
  cfg: RepoEditConfig
): Promise<RepoEditOutput> {
  if (!Array.isArray(input.edits) || input.edits.length === 0) {
    throw new GithubRefusedError("edits-empty", "edits must be a non-empty array");
  }
  if (input.edits.length > LIMITS.EDITS_PER_COMMIT_MAX) {
    throw new GithubRefusedError(
      "edits-too-many",
      `edits.length=${input.edits.length} exceeds limit ${LIMITS.EDITS_PER_COMMIT_MAX}`
    );
  }
  for (const e of input.edits) {
    if (typeof e.path !== "string" || e.path.length === 0) {
      throw new GithubRefusedError("edit-path-required", "every edit.path must be a non-empty string");
    }
  }

  const branch = assertBranchPrefix(input.branch, {
    prefix: cfg.branchPrefix,
    baseBranch: cfg.baseBranch,
  });

  const absolutePaths: string[] = [];
  for (const e of input.edits) {
    const abs = await assertSafeRepoPath(e.path, cfg.workingDir);
    assertAllowlisted(e.path, {
      allowlistPaths: cfg.allowlistPaths,
      denylistPaths: cfg.denylistPaths,
    });
    absolutePaths.push(abs);
  }

  for (const e of input.edits) {
    validateEdit(e);
  }

  if (typeof input.commit_message !== "string" || input.commit_message.length === 0) {
    throw new GithubRefusedError("commit-message-empty", "commit_message required");
  }
  assertWithinLimit(input.commit_message, LIMITS.COMMIT_MESSAGE_MAX_BYTES, "commit_message");
  assertNoTokens(input.commit_message, "commit_message");

  const newlineIdx = input.commit_message.indexOf("\n");
  const subject =
    newlineIdx === -1 ? input.commit_message : input.commit_message.slice(0, newlineIdx);
  if (subject.length > LIMITS.COMMIT_MESSAGE_SUBJECT_MAX_CHARS) {
    throw new GithubRefusedError(
      "commit-message-subject-too-long",
      `commit_message subject is ${subject.length} chars (max ${LIMITS.COMMIT_MESSAGE_SUBJECT_MAX_CHARS})`
    );
  }

  if (
    brokerWriteEnabled({
      brokerUrl: cfg.brokerUrl ?? "",
      writeAuthFile: cfg.writeAuthFile ?? "",
      requireBrokerWrites: cfg.requireBrokerWrites,
    })
  ) {
    return editThroughBroker(input, cfg, branch);
  }

  await ensureBranch(cfg.workingDir, branch, cfg.baseBranch);
  const bootstrap = await ensurePrerequisites(cfg);

  const originalContents = new Map<string, string | null>();
  for (let i = 0; i < input.edits.length; i++) {
    const e = input.edits[i];
    const abs = absolutePaths[i];
    try {
      const original = await readOrNull(abs);
      originalContents.set(abs, original);
      const next = applyEdit(original, e);
      await writeAtomic(abs, next);
    } catch (err) {
      await rollbackWorkingTree(cfg.workingDir, absolutePaths, originalContents);
      throw err;
    }
  }

  let preflightResult: RepoEditOutput["preflight"];
  let preflightFailed = false;
  if (cfg.preflight.cmd && cfg.preflight.cmd.length > 0) {
    const r = await runPreflight({
      cmd: cfg.preflight.cmd,
      cwd: cfg.workingDir,
      timeoutSeconds: cfg.preflight.timeoutSeconds,
    });
    preflightResult = {
      ran: true,
      exit_code: r.exitCode,
      stdout: r.stdout,
      stderr: r.stderr,
    };
    if (r.exitCode !== 0) {
      preflightFailed = true;
    }
  } else {
    preflightResult = { ran: false, exit_code: 0, stdout: "", stderr: "" };
  }

  if (preflightFailed) {
    await rollbackWorkingTree(cfg.workingDir, absolutePaths, originalContents);
    throw new GithubRefusedError(
      "preflight-failed",
      `preflight ${JSON.stringify(cfg.preflight.cmd)} exited non-zero: ${preflightResult.stderr || preflightResult.stdout}`
    );
  }

  for (const abs of absolutePaths) {
    try {
      await execFileAsync("git", ["add", "--", relPath(cfg.workingDir, abs)], {
        cwd: cfg.workingDir,
      });
    } catch (err) {
      await rollbackWorkingTree(cfg.workingDir, absolutePaths, originalContents);
      throw new GithubRefusedError(
        "git-add-failed",
        `git add failed for ${abs}: ${(err as Error).message}`
      );
    }
  }

  let newSha = "";
  try {
    const result = await execFileAsync("git", ["commit", "-m", input.commit_message], {
      cwd: cfg.workingDir,
    });
    const match = result.stdout.match(/\[[^\]]+\s+([0-9a-f]+)\]/);
    newSha = match ? match[1] : "";
  } catch (err) {
    await rollbackWorkingTree(cfg.workingDir, absolutePaths, originalContents);
    throw new GithubRefusedError(
      "git-commit-failed",
      `git commit failed: ${(err as Error).message}`
    );
  }

  return {
    branch,
    new_commit_sha: newSha,
    files_changed: input.edits.map((e) => e.path),
    preflight: preflightResult,
    bootstrap: { ran: bootstrap.ran, exit_code: bootstrap.exitCode, stderr: bootstrap.stderr },
  };
}

interface BrokerRepoEditResult {
  branch?: unknown;
  new_commit_sha?: unknown;
  files_changed?: unknown;
}

async function resolveBranchHead(cfg: RepoEditConfig, branch: string): Promise<string | null> {
  const owner = cfg.repoOwner ?? "";
  const repo = cfg.repoName ?? "";

  if (brokerReadEnabled({ brokerUrl: cfg.brokerUrl ?? "", writeAuthFile: cfg.writeAuthFile ?? "" })) {
    try {
      const data = await brokerRead<{ sha?: unknown }>(
        { brokerUrl: cfg.brokerUrl ?? "", writeAuthFile: cfg.writeAuthFile ?? "" },
        "/v1/read/base-sha",
        { repo: `${owner}/${repo}`, ref: branch }
      );
      return typeof data.sha === "string" ? data.sha : null;
    } catch (err) {
      if (err instanceof GithubRefusedError && err.code === "ref-not-found") return null;
      throw err;
    }
  }

  const token = cfg.githubToken ?? "";
  if (!owner || !repo || !token) {
    throw new GithubRefusedError(
      "broker-read-credential-missing",
      "broker 写模式需要只读仓库令牌来确认分支基点"
    );
  }
  const ref = branch.split("/").map(encodeURIComponent).join("/");
  const response = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/git/ref/heads/${ref}`,
    {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "mmw-tools",
      },
    }
  );
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new GithubRefusedError(
      "branch-head-failed",
      `读取 ${branch} 的 head 失败（HTTP ${response.status}）`
    );
  }
  const data = (await response.json()) as { object?: { sha?: unknown } };
  return typeof data.object?.sha === "string" ? data.object.sha : null;
}

async function editThroughBroker(
  input: RepoEditInput,
  cfg: RepoEditConfig,
  branch: string
): Promise<RepoEditOutput> {
  const baseSha =
    (await resolveBranchHead(cfg, branch)) ?? (await resolveBranchHead(cfg, cfg.baseBranch));
  if (!baseSha) {
    throw new GithubRefusedError(
      "base-sha-unavailable",
      `无法确定 ${branch} 或 ${cfg.baseBranch} 的当前提交`
    );
  }

  const result = await brokerWrite<BrokerRepoEditResult>(
    {
      brokerUrl: cfg.brokerUrl ?? "",
      writeAuthFile: cfg.writeAuthFile ?? "",
      requireBrokerWrites: cfg.requireBrokerWrites,
    },
    "/v1/write/repo_edit",
    {
      branch,
      base_sha: baseSha,
      message: input.commit_message,
      edits: input.edits,
      repo: cfg.repo,
    }
  );

  return {
    branch: typeof result.branch === "string" ? result.branch : branch,
    new_commit_sha: typeof result.new_commit_sha === "string" ? result.new_commit_sha : "",
    files_changed: Array.isArray(result.files_changed)
      ? (result.files_changed as string[])
      : input.edits.map((e) => e.path),
    preflight: { ran: false, exit_code: 0, stdout: "", stderr: "" },
    bootstrap: { ran: false, exit_code: 0, stderr: "" },
  };
}

async function ensurePrerequisites(cfg: RepoEditConfig): Promise<{
  ran: boolean;
  exitCode: number;
  stderr: string;
}> {
  const boot = cfg.bootstrap;
  if (!boot || !boot.cmd || boot.cmd.trim().length === 0) {
    return { ran: false, exitCode: 0, stderr: "" };
  }
  if (boot.whenMissing && existsSync(join(cfg.workingDir, boot.whenMissing))) {
    return { ran: false, exitCode: 0, stderr: "" };
  }

  const r = await runPreflight({
    cmd: boot.cmd,
    cwd: cfg.workingDir,
    timeoutSeconds: boot.timeoutSeconds,
  });
  if (r.exitCode !== 0) {
    throw new GithubRefusedError(
      "bootstrap-failed",
      `bootstrap command ${JSON.stringify(boot.cmd)} failed (exit ${r.exitCode}): ${
        r.stderr || r.stdout || "no output"
      }`
    );
  }
  return { ran: true, exitCode: r.exitCode, stderr: r.stderr };
}

function validateEdit(e: Edit): void {
  switch (e.mode) {
    case "replace": {
      if (typeof e.find !== "string" || e.find.length === 0) {
        throw new GithubRefusedError("edit-find-required", "replace mode requires non-empty find");
      }
      if (typeof e.replace !== "string") {
        throw new GithubRefusedError("edit-replace-required", "replace mode requires replace string");
      }
      assertWithinLimit(e.find, LIMITS.EDIT_CONTENT_MAX_BYTES, "edit.find");
      assertWithinLimit(e.replace, LIMITS.EDIT_CONTENT_MAX_BYTES, "edit.replace");
      return;
    }
    case "insert": {
      if (typeof e.content !== "string" || e.content.length === 0) {
        throw new GithubRefusedError("edit-content-required", "insert mode requires non-empty content");
      }
      assertWithinLimit(e.content, LIMITS.EDIT_CONTENT_MAX_BYTES, "edit.content");
      return;
    }
    case "patch": {
      if (typeof e.patch !== "string" || e.patch.length === 0) {
        throw new GithubRefusedError("edit-patch-required", "patch mode requires non-empty patch");
      }
      assertWithinLimit(e.patch, LIMITS.EDIT_CONTENT_MAX_BYTES, "edit.patch");
      if (!/^--- |^---$|^diff --git /m.test(e.patch)) {
        throw new GithubRefusedError(
          "edit-patch-malformed",
          "patch does not look like a unified diff (expected `--- a/...` header or `diff --git ...`)"
        );
      }
      return;
    }
    default: {
      throw new GithubRefusedError(
        "edit-mode-invalid",
        `unknown edit mode: ${JSON.stringify((e as { mode: unknown }).mode)}`
      );
    }
  }
}

function applyEdit(original: string | null, e: Edit): string {
  switch (e.mode) {
    case "replace": {
      if (original === null) {
        throw new GithubRefusedError(
          "replace-no-file",
          `replace mode requires existing file at ${e.path}`
        );
      }
      if (!original.includes(e.find!)) {
        throw new GithubRefusedError(
          "find-not-found",
          `find string not found in ${e.path} (cannot replace a substring that doesn't exist)`
        );
      }
      const occurrences = original.split(e.find!).length - 1;
      if (occurrences !== 1) {
        throw new GithubRefusedError(
          "find-ambiguous",
          `find string matches ${occurrences} occurrences in ${e.path}; supply a more specific snippet`
        );
      }
      return original.replace(e.find!, e.replace!);
    }
    case "insert": {
      return (original ?? "") + e.content!;
    }
    case "patch": {
      throw new GithubRefusedError(
        "patch-not-implemented-v1",
        "patch mode is not implemented in v1; use replace (path-level edit) or insert (append)"
      );
    }
  }
}

async function readOrNull(targetPath: string): Promise<string | null> {
  try {
    return await readFile(targetPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

async function writeAtomic(targetPath: string, content: string): Promise<void> {
  const dir = dirname(targetPath);
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  await writeFile(tmp, content, "utf8");
  try {
    await rename(tmp, targetPath);
  } catch (err) {
    try {
      await unlink(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

function relPath(workingDir: string, abs: string): string {
  if (abs.startsWith(workingDir)) {
    let rel = abs.slice(workingDir.length);
    if (rel.startsWith("/") || rel.startsWith("\\")) rel = rel.slice(1);
    return rel.replace(/\\/g, "/");
  }
  return abs;
}

async function ensureBranch(
  workingDir: string,
  branch: string,
  baseBranch: string
): Promise<void> {
  const list = await execFileAsync("git", ["branch", "--list", branch], { cwd: workingDir });
  if (list.stdout.trim().length > 0) {
    await execFileAsync("git", ["checkout", branch], { cwd: workingDir });
    return;
  }
  try {
    await execFileAsync("git", ["checkout", "-b", branch, `origin/${branch}`], {
      cwd: workingDir,
    });
    return;
  } catch {
    /* create from local base */
  }
  await execFileAsync("git", ["checkout", "-b", branch, baseBranch], { cwd: workingDir });
}

async function rollbackWorkingTree(
  workingDir: string,
  absolutePaths: string[],
  originals: Map<string, string | null>
): Promise<void> {
  const rels = absolutePaths.map((p) => relPath(workingDir, p));
  try {
    await execFileAsync("git", ["checkout", "--", ...rels], { cwd: workingDir });
  } catch {
    for (const abs of absolutePaths) {
      const original = originals.get(abs);
      if (original === null) {
        try {
          await unlink(abs);
        } catch {
          /* ignore */
        }
      } else if (typeof original === "string") {
        try {
          await writeAtomic(abs, original);
        } catch {
          /* ignore */
        }
      }
    }
  }
}
