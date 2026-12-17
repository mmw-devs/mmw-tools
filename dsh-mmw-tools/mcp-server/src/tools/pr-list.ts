/**
 * dsh-mmw-tools MCP server — pr_list tool.
 *
 * Lists pull requests on the bound repository. Lower-priority tool;
 * output is structured and goes through redactTokens before return.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  redactTokens,
  GithubRefusedError,
} from "../guard.js";
import { brokerRead, brokerReadEnabled } from "../broker-read.js";
import { derivePrStatus, type PrStatus, type ReviewIdentity, type ReviewState } from "./review-types.js";

const execFileAsync = promisify(execFile);

export interface PrListInput {
  state?: "open" | "closed" | "all";
  base?: string;
}

export interface PrListItem {
  number: number;
  /** Human-facing PR status: 待审 / 需修改 / 已批准 / 已合并 / 已关闭 / 草稿. */
  status: PrStatus;
  title: string;
  state: string;
  head_branch: string;
  base_branch: string;
  url: string;
  created_at: string;
  review_state?: ReviewState;
  review_identity?: ReviewIdentity;
}

export interface PrListOutput {
  items: PrListItem[];
}

export interface PrListConfig {
  workingDir: string;
  baseBranch: string;
  repoOwner: string;
  repoName: string;
  brokerUrl?: string;
  writeAuthFile?: string;
}

export async function prList(
  input: PrListInput,
  cfg: PrListConfig
): Promise<PrListOutput> {
  const state = input.state ?? "open";
  const base = input.base ?? cfg.baseBranch;

  if (brokerReadEnabled({ brokerUrl: cfg.brokerUrl ?? "", writeAuthFile: cfg.writeAuthFile ?? "" })) {
    const data = await brokerRead<{ items?: unknown }>(
      { brokerUrl: cfg.brokerUrl ?? "", writeAuthFile: cfg.writeAuthFile ?? "" },
      "/v1/read/pulls",
      {
        repo: `${cfg.repoOwner}/${cfg.repoName}`,
        state,
        base,
      }
    );
    return { items: mapBrokerRows(Array.isArray(data.items) ? data.items : []) };
  }

  const args = [
    "pr", "list",
    "--state", state,
    "--base", base,
    "--json", "number,title,state,isDraft,headRefName,baseRefName,url,createdAt",
  ];

  let stdout = "";
  try {
    const result = await execFileAsync("gh", args, {
      cwd: cfg.workingDir,
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    });
    stdout = result.stdout;
  } catch (err) {
    throw new GithubRefusedError(
      "pr-list-failed",
      `gh pr list failed: ${(err as Error).message}`
    );
  }

  // gh returns valid JSON array (possibly empty).
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new GithubRefusedError(
      "pr-list-malformed",
      `gh pr list returned non-JSON: ${stdout.slice(0, 200)}`
    );
  }
  if (!Array.isArray(parsed)) {
    return { items: [] };
  }

  const items: PrListItem[] = [];
  for (const row of parsed) {
    if (typeof row !== "object" || row === null) continue;
    const r = row as Record<string, unknown>;
    const state = typeof r.state === "string" ? r.state : "UNKNOWN";
    items.push({
      number: typeof r.number === "number" ? r.number : 0,
      status: derivePrStatus({ state, draft: r.isDraft === true }),
      title: redactTokens(typeof r.title === "string" ? r.title : ""),
      state,
      head_branch: typeof r.headRefName === "string" ? r.headRefName : "",
      base_branch: typeof r.baseRefName === "string" ? r.baseRefName : "",
      url: typeof r.url === "string" ? r.url : "",
      created_at: typeof r.createdAt === "string" ? r.createdAt : "",
    });
  }

  return { items };
}

/** GitHub REST rows, mapped to the same shape as the `gh` path. */
function mapBrokerRows(rows: unknown[]): PrListItem[] {
  const items: PrListItem[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const r = row as Record<string, unknown>;
    const head = (r.head ?? {}) as Record<string, unknown>;
    const base = (r.base ?? {}) as Record<string, unknown>;
    const state = typeof r.state === "string" ? r.state : "UNKNOWN";
    const reviewState = r.review_state as ReviewState | undefined;
    items.push({
      number: typeof r.number === "number" ? r.number : 0,
      status: derivePrStatus({
        state,
        draft: r.draft === true,
        mergeState: typeof r.mergeable_state === "string" ? r.mergeable_state : undefined,
        reviewState,
      }),
      title: redactTokens(typeof r.title === "string" ? r.title : ""),
      state,
      head_branch: typeof head.ref === "string" ? head.ref : "",
      base_branch: typeof base.ref === "string" ? base.ref : "",
      url: typeof r.html_url === "string" ? r.html_url : "",
      created_at: typeof r.created_at === "string" ? r.created_at : "",
      ...(reviewState !== undefined ? { review_state: reviewState } : {}),
      ...(r.review_identity !== undefined
        ? { review_identity: r.review_identity as ReviewIdentity }
        : {}),
    });
  }
  return items;
}