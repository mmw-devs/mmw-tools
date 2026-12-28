import { readFile } from "node:fs/promises";

import {
  assertSafeRepoPath,
  assertWithinLimit,
  GithubRefusedError,
  LIMITS,
} from "../guard.js";

export interface RepoReadInput {
  path: string;
  max_bytes?: number;
}

export interface RepoReadOutput {
  content: string;
  sha: string;
  truncated: boolean;
  byte_size: number;
}

export interface RepoReadConfig {
  workingDir: string;
}

export async function repoRead(
  input: RepoReadInput,
  cfg: RepoReadConfig
): Promise<RepoReadOutput> {
  if (typeof input.path !== "string" || input.path.length === 0) {
    throw new GithubRefusedError("path-required", "path is required");
  }

  const absolutePath = await assertSafeRepoPath(input.path, cfg.workingDir);

  let maxBytes: number = LIMITS.READ_MAX_BYTES;
  if (typeof input.max_bytes === "number" && input.max_bytes > 0) {
    maxBytes = Math.min(input.max_bytes, LIMITS.READ_HARD_CAP_BYTES);
  }

  let buffer: Buffer;
  try {
    buffer = await readFile(absolutePath);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ENOENT") {
      throw new GithubRefusedError("file-not-found", `file not found: ${input.path}`);
    }
    throw err;
  }

  const truncated = buffer.length > maxBytes;
  const slice = truncated ? buffer.subarray(0, maxBytes) : buffer;

  if (slice.includes(0)) {
    throw new GithubRefusedError(
      "file-binary",
      `file ${input.path} appears to be binary (NUL byte within first ${maxBytes} bytes)`
    );
  }

  const content = slice.toString("utf8");
  assertWithinLimit(content, LIMITS.READ_HARD_CAP_BYTES, "content");

  let hash = 0xcbf29ce484222325n;
  for (const byte of slice) {
    hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  const sha = hash.toString(16).padStart(16, "0");

  return {
    content,
    sha,
    truncated,
    byte_size: buffer.length,
  };
}
