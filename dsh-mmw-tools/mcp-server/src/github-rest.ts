/**
 * Minimal GitHub REST client for the MCP child's standalone fallback.
 *
 * This project must not depend on the `gh` CLI anywhere: the users are
 * Feishu members on machines that do not have `gh` installed. When the broker
 * read/write proxy is not configured, the tools authenticate directly with
 * the short-lived installation token the host writes to GHOST_TOKEN_FILE.
 */
import { GithubRefusedError } from "./guard.js";

export interface GitHubTokenConfig {
  githubToken?: string | null;
}

export function requireGitHubToken(
  cfg: GitHubTokenConfig,
  action: string,
  code = "github-token-missing"
): string {
  const token = (cfg.githubToken ?? "").trim();
  if (!token) {
    throw new GithubRefusedError(
      code,
      `本地回退路径需要 GitHub installation token 才能${action}。` +
        `没有可用的 token：请先完成飞书登录，或设置 GHOST_TOKEN。`
    );
  }
  return token;
}

export interface GitHubRequestOptions {
  /** What the call is doing; appears in refusal messages. */
  action: string;
  tokenConfig: GitHubTokenConfig;
  /** Error code when GitHub is unreachable or returns a non-2xx response. */
  errorCode?: string;
  body?: unknown;
  accept?: string;
  /** Let the caller inspect non-2xx responses instead of throwing. */
  allowErrorStatuses?: number[];
  /** Treat 404 as a caller-handled result instead of an error. */
  allowNotFound?: boolean;
}

export interface GitHubResponse {
  status: number;
  ok: boolean;
  text: string;
}

export async function githubRequest(
  method: string,
  path: string,
  opts: GitHubRequestOptions
): Promise<GitHubResponse> {
  const token = requireGitHubToken(
    opts.tokenConfig,
    opts.action,
    opts.errorCode ?? "github-token-missing"
  );
  const headers: Record<string, string> = {
    accept: opts.accept ?? "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "x-github-api-version": "2022-11-28",
    "user-agent": "dsh-mmw-tools",
  };
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }

  let response: Response;
  try {
    response = await fetch(`https://api.github.com${path}`, { method, headers, body });
  } catch (err) {
    throw new GithubRefusedError(
      opts.errorCode ?? "github-unreachable",
      `${opts.action}失败：无法访问 GitHub API（${
        err instanceof Error ? err.message : String(err)
      }）`
    );
  }

  const text = await response.text().catch(() => "");
  const allowed =
    response.ok ||
    (opts.allowNotFound === true && response.status === 404) ||
    (opts.allowErrorStatuses?.includes(response.status) ?? false);
  if (!allowed) {
    throw new GithubRefusedError(
      opts.errorCode ?? "github-request-failed",
      `${opts.action}失败（HTTP ${response.status}）：${describeGitHubError(text)}`
    );
  }
  return { status: response.status, ok: response.ok, text };
}

export function describeGitHubError(text: string): string {
  try {
    const parsed = JSON.parse(text) as { message?: unknown };
    if (typeof parsed.message === "string" && parsed.message.trim() !== "") {
      return parsed.message.trim().slice(0, 300);
    }
  } catch {
    /* plain text body */
  }
  return (text.trim() || "empty response").slice(0, 300);
}

export async function githubJson<T>(
  method: string,
  path: string,
  opts: GitHubRequestOptions
): Promise<{ status: number; ok: boolean; data: T | null; text: string }> {
  const response = await githubRequest(method, path, opts);
  if (response.text.trim() === "") {
    return { status: response.status, ok: response.ok, data: null, text: response.text };
  }
  try {
    return {
      status: response.status,
      ok: response.ok,
      data: JSON.parse(response.text) as T,
      text: response.text,
    };
  } catch {
    throw new GithubRefusedError(
      opts.errorCode ?? "github-malformed",
      `${opts.action}返回了非 JSON 响应：${response.text.slice(0, 200)}`
    );
  }
}

/** The subset of a GitHub pull-request object these tools read. */
export interface GitHubPull {
  number?: number;
  node_id?: string;
  state?: string;
  draft?: boolean;
  merged_at?: string | null;
  mergeable_state?: string | null;
  html_url?: string;
  title?: string;
  created_at?: string;
  head?: { ref?: string; sha?: string } | null;
  base?: { ref?: string } | null;
}

/** Normalize GitHub's lower-case REST state to gh's OPEN/CLOSED/MERGED. */
export function pullState(pr: GitHubPull): string {
  if (pr.merged_at) return "MERGED";
  return typeof pr.state === "string" ? pr.state.toUpperCase() : "UNKNOWN";
}

/** Normalize `mergeable_state` (clean/blocked/...) to gh's mergeStateStatus. */
export function pullMergeState(pr: GitHubPull): string {
  return typeof pr.mergeable_state === "string"
    ? pr.mergeable_state.toUpperCase()
    : "UNKNOWN";
}
