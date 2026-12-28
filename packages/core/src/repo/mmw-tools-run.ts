/**
 * Lightweight context bootstrap (`mmw_tools_run`).
 *
 * Reads AGENTS.md and README.md from the checkout, validates input, suggests
 * a branch name, and returns operating instructions without invoking an LLM.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";

import { CONTRACT_OPERATIONS } from "../contract/catalog.js";
import { assertInsideRepo, detectTokens, redactTokens } from "../util/redaction.js";

export interface EngineerRunInput {
  user_request: string;
  branch_name?: string;
  draft?: boolean;
}

export interface EngineerRunOutput {
  branch_suggestion: string;
  working_dir: string;
  repo: { owner: string; name: string; base_branch: string };
  agents_md_excerpt: string;
  readme_excerpt: string;
  agents_md_present: boolean;
  readme_present: boolean;
  allowlist: string[];
  denylist: string[];
  branch_prefix: string;
  preflight_cmd: string;
  tool_inventory: string[];
  instructions: string;
}

export interface EngineerRunConfig {
  workingDir: string;
  repo: { owner: string; name: string; baseBranch: string };
  allowlistPaths: string[];
  denylistPaths: string[];
  branchPrefix: string;
  preflightCmd: string;
}

export const RUN_LIMITS = {
  USER_REQUEST_MAX_BYTES: 8 * 1024,
  USER_REQUEST_MIN_BYTES: 1,
  BRANCH_NAME_MAX_BYTES: 200,
  AGENTS_MD_MAX_BYTES: 4 * 1024,
  README_MAX_BYTES: 2 * 1024,
} as const;

export class EngineerRunError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "EngineerRunError";
    this.code = code;
  }
}

export function validateRunInput(input: EngineerRunInput): void {
  if (typeof input.user_request !== "string" || input.user_request.length === 0) {
    throw new EngineerRunError("user-request-empty", "user_request required");
  }
  if (Buffer.byteLength(input.user_request, "utf8") > RUN_LIMITS.USER_REQUEST_MAX_BYTES) {
    throw new EngineerRunError(
      "user-request-too-long",
      `user_request exceeds ${RUN_LIMITS.USER_REQUEST_MAX_BYTES} bytes`
    );
  }
  const tokenHits = detectTokens(input.user_request);
  if (tokenHits.length > 0) {
    throw new EngineerRunError(
      "user-request-contains-token",
      `user_request contains token-shaped substrings: ${tokenHits
        .slice(0, 3)
        .map((h) => JSON.stringify(h))
        .join(", ")}${tokenHits.length > 3 ? ` (+${tokenHits.length - 3} more)` : ""}`
    );
  }
  if (input.branch_name !== undefined) {
    if (input.branch_name.length === 0) {
      throw new EngineerRunError("branch-name-empty", "branch_name must be non-empty");
    }
    if (Buffer.byteLength(input.branch_name, "utf8") > RUN_LIMITS.BRANCH_NAME_MAX_BYTES) {
      throw new EngineerRunError(
        "branch-name-too-long",
        `branch_name exceeds ${RUN_LIMITS.BRANCH_NAME_MAX_BYTES} bytes`
      );
    }
  }
}

export function suggestBranchName(userRequest: string, prefix: string): string {
  const today = new Date().toISOString().slice(0, 10);
  const words = userRequest
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 0)
    .slice(0, 5);
  let slug = words.join("-");
  if (slug.length === 0) slug = "update";
  if (slug.length > 50) slug = slug.slice(0, 50).replace(/-+$/, "");
  return `${prefix}${today}-${slug}`;
}

async function readWithCap(
  relPath: string,
  repoRoot: string,
  maxBytes: number
): Promise<{ present: boolean; content: string }> {
  assertInsideRepo(relPath, repoRoot, relPath);
  const absolute = path.resolve(repoRoot, relPath);
  try {
    const buf = await readFile(absolute);
    if (buf.length === 0) return { present: false, content: "" };
    const truncated = buf.length > maxBytes;
    const slice = truncated ? buf.subarray(0, maxBytes) : buf;
    if (slice.includes(0)) {
      return {
        present: true,
        content: `(binary file, ${buf.length} bytes, omitted)`,
      };
    }
    return { present: true, content: slice.toString("utf8") };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { present: false, content: "" };
    }
    throw err;
  }
}

function buildInstructions(out: Omit<EngineerRunOutput, "instructions">): string {
  return [
    `OPERATING ENVIRONMENT`,
    `  Repo: ${out.repo.owner}/${out.repo.name}`,
    `  Base branch: ${out.repo.base_branch}`,
    `  Working directory: ${out.working_dir}`,
    `  Branch prefix: ${out.branch_prefix} (any push/branch MUST start with this)`,
    ``,
    `WHAT YOU MAY EDIT`,
    `  Allowlist:`,
    ...out.allowlist.map((p) => `    - ${p}`),
    ``,
    `WHAT YOU MAY NOT EDIT (denylist)`,
    ...out.denylist.map((p) => `    - ${p}`),
    ``,
    `PRE-COMMIT CHECK`,
    `  Before every commit the host runs: ${out.preflight_cmd}`,
    `  If preflight exits non-zero, the commit is refused automatically.`,
    ``,
    `RECOMMENDED BRANCH`,
    `  ${out.branch_suggestion}`,
    ``,
    `TOOLS YOU SHOULD USE`,
    ...out.tool_inventory.map((t) => `  - ${t}`),
    ``,
    `WORKFLOW`,
    `  1. Run repo_status to confirm the working copy state.`,
    `  2. If working_dir is empty (not yet cloned), call repo_clone first.`,
    `  3. Read project files with repo_read / repo_search to understand current state.`,
    `  4. Apply your changes via repo_edit. The host validates paths against`,
    `     the allowlist and commit_message + PR title against a token blacklist.`,
    `  5. Open a draft PR via pr_create (default: draft=true). Merge/review/close`,
    `     always require explicit human confirmation.`,
    ``,
    `HARD RULES`,
    `  - Never push directly to ${out.repo.base_branch}.`,
    `  - Never edit anything outside the allowlist.`,
    `  - Never include credentials, tokens, or API keys in commit messages`,
    `    or PR titles/bodies.`,
  ].join("\n");
}

export async function engineerRun(
  input: EngineerRunInput,
  cfg: EngineerRunConfig
): Promise<EngineerRunOutput> {
  validateRunInput(input);

  const branch =
    input.branch_name ?? suggestBranchName(input.user_request, cfg.branchPrefix);

  const [agentsMd, readme] = await Promise.all([
    readWithCap("AGENTS.md", cfg.workingDir, RUN_LIMITS.AGENTS_MD_MAX_BYTES),
    readWithCap("README.md", cfg.workingDir, RUN_LIMITS.README_MAX_BYTES),
  ]);

  const agentsMdExcerpt = agentsMd.present
    ? redactTokens(agentsMd.content)
    : "(no AGENTS.md found in working copy)";
  const readmeExcerpt = readme.present
    ? redactTokens(readme.content)
    : "(no README.md found in working copy)";

  // Derive tool inventory directly from the generated contract catalog (SSOT).
  const toolInventory = CONTRACT_OPERATIONS.map((op) => op.publicName);

  const out: Omit<EngineerRunOutput, "instructions"> = {
    branch_suggestion: branch,
    working_dir: cfg.workingDir,
    repo: {
      owner: cfg.repo.owner,
      name: cfg.repo.name,
      base_branch: cfg.repo.baseBranch,
    },
    agents_md_excerpt: agentsMdExcerpt,
    readme_excerpt: readmeExcerpt,
    agents_md_present: agentsMd.present,
    readme_present: readme.present,
    allowlist: [...cfg.allowlistPaths],
    denylist: [...cfg.denylistPaths],
    branch_prefix: cfg.branchPrefix,
    preflight_cmd: cfg.preflightCmd,
    tool_inventory: toolInventory,
  };

  return { ...out, instructions: buildInstructions(out) };
}
