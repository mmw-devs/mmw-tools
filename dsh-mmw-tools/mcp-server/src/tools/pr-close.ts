import { GithubRefusedError } from "../guard.js";
import { brokerWrite, brokerWriteEnabled } from "../broker-write.js";
import { githubJson, githubRequest, pullState, type GitHubPull } from "../github-rest.js";

export interface PrCloseInput {
  pr_number: number;
}

export interface PrCloseConfig {
  repo?: string;
  workingDir: string;
  repoOwner: string;
  repoName: string;
  branchPrefix: string;
  /** Installation token used when the broker write proxy is not configured. */
  githubToken?: string | null;
  brokerUrl?: string;
  writeAuthFile?: string;
}

interface PrView {
  number: number;
  state: string;
  headRefName: string;
}

/**
 * Close a PR without merging it.
 *
 * The broker path is the normal one: it checks the `pr_close` operation
 * against the Feishu route table, refuses PRs outside `content/*`, and is
 * idempotent for an already closed/merged PR. The standalone fallback uses
 * the GitHub REST API directly with the installation token; it never shells
 * out to the `gh` CLI.
 *
 * The host asks for confirmation before this tool runs (`tools/pre-execute`),
 * because closing is a state change people should make deliberately.
 */
export async function prClose(
  input: PrCloseInput,
  cfg: PrCloseConfig
): Promise<{ number: number; closed: boolean; already: boolean }> {
  const number = input.pr_number;
  if (!Number.isInteger(number) || number <= 0) {
    throw new GithubRefusedError("bad-pr-number", `pr_number 必须是正整数，收到 ${String(input.pr_number)}`);
  }

  const brokerCfg = {
    brokerUrl: cfg.brokerUrl ?? "",
    writeAuthFile: cfg.writeAuthFile ?? "",
  };
  if (brokerWriteEnabled(brokerCfg)) {
    const result = await brokerWrite<{
      number: number;
      closed: boolean;
      already?: boolean;
    }>(brokerCfg, "/v1/write/pr_close", { pr_number: number, repo: cfg.repo });
    return {
      number: result.number ?? number,
      closed: true,
      already: Boolean(result.already),
    };
  }

  const repo = `${cfg.repoOwner}/${cfg.repoName}`;
  let view: PrView;
  try {
    const result = await githubJson<GitHubPull>(
      "GET",
      `/repos/${repo}/pulls/${number}`,
      {
        action: `读取 PR #${number}`,
        errorCode: "pr-view-failed",
        tokenConfig: cfg,
      }
    );
    const pr = result.data ?? {};
    view = {
      number: typeof pr.number === "number" ? pr.number : number,
      state: pullState(pr),
      headRefName: typeof pr.head?.ref === "string" ? pr.head.ref : "",
    };
  } catch (err) {
    if (err instanceof GithubRefusedError) throw err;
    throw new GithubRefusedError(
      "pr-view-failed",
      `无法读取 PR #${number}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (view.state !== "OPEN") {
    return { number, closed: true, already: true };
  }
  if (!view.headRefName.startsWith(cfg.branchPrefix)) {
    throw new GithubRefusedError(
      "branch-prefix",
      `PR #${number} 的头分支不是 ${cfg.branchPrefix}*，拒绝关闭`
    );
  }

  await githubRequest("PATCH", `/repos/${repo}/pulls/${number}`, {
    action: `关闭 PR #${number}`,
    errorCode: "pr-close-failed",
    body: { state: "closed" },
    tokenConfig: cfg,
  });
  return { number, closed: true, already: false };
}
