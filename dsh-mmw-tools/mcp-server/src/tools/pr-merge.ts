import { GithubRefusedError } from "../guard.js";
import { brokerWrite, brokerWriteEnabled } from "../broker-write.js";
import {
  describeGitHubError,
  githubJson,
  githubRequest,
  pullMergeState,
  pullState,
  type GitHubPull,
} from "../github-rest.js";
import {
  evaluateMergeContract,
  extractCommands,
  type OpsContract,
} from "./contract-gate.js";

export type MergeMethod = "merge" | "squash" | "rebase";

export interface PrMergeInput {
  pr_number: number;
  merge_method?: MergeMethod;
  commit_title?: string;
}

export interface PrMergeConfig {
  repo?: string;
  workingDir: string;
  repoOwner: string;
  repoName: string;
  branchPrefix: string;
  brokerUrl?: string;
  writeAuthFile?: string;
  /** GitHub installation token; used for the contract reads below. */
  githubToken?: string | null;
}

interface PrView {
  number: number;
  isDraft: boolean;
  state: string;
  headRefName: string;
  headSha: string;
  nodeId: string;
  mergeStateStatus?: string;
}

interface CommitRow {
  sha?: string;
  commit?: { message?: string };
}

/**
 * Read `contract/operations.json` at the PR head, if the repository has one.
 *
 * `null` means "this repository does not use the operations contract" — the
 * gate is skipped rather than failing every merge in a repository that never
 * opted in. A read error that is not a 404 is a refusal: without the contract
 * the level cannot be proven.
 */
async function readContract(
  repo: string,
  ref: string,
  cfg: PrMergeConfig
): Promise<OpsContract | null> {
  const response = await githubRequest(
    "GET",
    `/repos/${repo}/contents/contract/operations.json?ref=${encodeURIComponent(ref)}`,
    {
      action: `读取 ${repo} 的 contract/operations.json`,
      errorCode: "contract-unreadable",
      accept: "application/vnd.github.raw",
      allowNotFound: true,
      tokenConfig: cfg,
    }
  );
  if (response.status === 404) return null;
  try {
    return JSON.parse(response.text) as OpsContract;
  } catch {
    throw new GithubRefusedError(
      "contract-unreadable",
      `无法解析 ${repo} 的 contract/operations.json，拒绝合并：${response.text
        .trim()
        .slice(0, 300)}`
    );
  }
}

/**
 * Refuse a merge the repository's own contract marks as human-only.
 *
 * Reads the op-log `command` from the PR's commits and looks it up in the
 * contract at the PR head. Fails closed when a command is present but
 * unknown, or when the level does not declare `agentMerge`.
 */
async function assertAgentMayMerge(
  cfg: PrMergeConfig,
  repo: string,
  number: number
): Promise<void> {
  let headSha = "";
  let messages: string[] = [];
  try {
    const pr = await githubJson<GitHubPull>(
      "GET",
      `/repos/${repo}/pulls/${number}`,
      {
        action: `读取 PR #${number} 的提交信息`,
        errorCode: "pr-commits-unreadable",
        tokenConfig: cfg,
      }
    );
    headSha = typeof pr.data?.head?.sha === "string" ? pr.data.head.sha : "";
    const commits = await githubJson<CommitRow[]>(
      "GET",
      `/repos/${repo}/pulls/${number}/commits?per_page=100`,
      {
        action: `读取 PR #${number} 的提交信息`,
        errorCode: "pr-commits-unreadable",
        tokenConfig: cfg,
      }
    );
    messages = (commits.data ?? []).map((row) =>
      typeof row.commit?.message === "string" ? row.commit.message : ""
    );
  } catch (err) {
    throw new GithubRefusedError(
      "pr-commits-unreadable",
      `无法读取 PR #${number} 的提交信息，无法确认操作级别，拒绝合并：${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  const contract = await readContract(repo, headSha, cfg);
  if (contract === null) return;

  const commands = messages.flatMap((message) => extractCommands(message));
  const verdict = evaluateMergeContract(contract, commands);
  if (!verdict.allowed) {
    throw new GithubRefusedError(
      "contract-merge-forbidden",
      `PR #${number} 契约检查未通过：${verdict.reason}。` +
        `根据 contract/operations.json 的 agentMerge，该 PR 只能由人工在 PR 平台合并。`
    );
  }
}

/**
 * Merge a pull request, but only when the human has asked for it.
 *
 * The consent half lives in the host: `apply()` installs a
 * `tools/pre-execute` gate that answers `ask` for this tool, so the call
 * cannot complete without a person confirming in the UI.
 *
 * This half enforces only what GitHub cannot:
 *   - the PR belongs to this plugin's content/* branches,
 *   - in the standalone fallback, the operations contract at the PR head has
 *     not marked any declared op-log `command` as `agentMerge: false` (see
 *     `contract-gate.ts`; the broker does the same check in broker mode), and
 *   - it is not still a draft (a draft is marked ready first: the human has
 *     already approved the merge, and sending them to the web UI to click
 *     "Ready for review" adds a step without adding a decision).
 *
 * The contract check is fail-closed: if a repository has
 * `contract/operations.json` but the PR's op-log names no command, or a
 * command the contract does not know, the merge is refused. Repositories
 * without that file are unaffected.
 *
 * It deliberately does **not** re-derive "is CI green". `mergeStateStatus`
 * is GitHub's own verdict, computed from branch protection - required checks,
 * required reviews, conflicts. Relaying that verdict keeps GitHub the single
 * authority; enumerating check names here would be a second, drifting copy of
 * the same rule.
 */
export async function prMerge(
  input: PrMergeInput,
  cfg: PrMergeConfig
): Promise<{ number: number; merged: boolean; method: MergeMethod; branch: string }> {
  const repo = `${cfg.repoOwner}/${cfg.repoName}`;
  const number = input.pr_number;

  if (!Number.isInteger(number) || number <= 0) {
    throw new GithubRefusedError("bad-pr-number", `pr_number 必须是正整数，收到 ${String(input.pr_number)}`);
  }

  const method: MergeMethod = input.merge_method ?? "squash";
  if (!["merge", "squash", "rebase"].includes(method)) {
    throw new GithubRefusedError("bad-merge-method", `不支持的 merge_method: ${String(method)}`);
  }

  // ---------- Broker proxy ----------
  // The host already asked the human; the broker additionally pins the
  // approval to this PR, this head SHA and a five-minute window, and consumes
  // it on use. That makes a replayed or stale call fail instead of merging
  // whatever the branch happens to point at later.
  if (
    brokerWriteEnabled({
      brokerUrl: cfg.brokerUrl ?? "",
      writeAuthFile: cfg.writeAuthFile ?? "",
    })
  ) {
    const approval = await brokerWrite<{
      approval_id?: unknown;
      head_sha?: unknown;
    }>(
      { brokerUrl: cfg.brokerUrl ?? "", writeAuthFile: cfg.writeAuthFile ?? "" },
      "/v1/write/pr_merge/approval",
      {
        pr_number: number,
        merge_method: method,
        commit_title: input.commit_title,
        repo: cfg.repo,
      },
      { timeoutMs: 90_000 }
    );
    const approvalId =
      typeof approval.approval_id === "string" ? approval.approval_id : "";
    const headSha = typeof approval.head_sha === "string" ? approval.head_sha : "";
    if (!approvalId || !headSha) {
      throw new GithubRefusedError(
        "approval-invalid",
        "broker 没有返回有效的合并审批凭据"
      );
    }
    const merged = await brokerWrite<{ branch?: unknown }>(
      { brokerUrl: cfg.brokerUrl ?? "", writeAuthFile: cfg.writeAuthFile ?? "" },
      "/v1/write/pr_merge",
      {
        approval_id: approvalId,
        pr_number: number,
        head_sha: headSha,
        merge_method: method,
        commit_title: input.commit_title,
        repo: cfg.repo,
      },
      { timeoutMs: 120_000 }
    );
    return {
      number,
      merged: true,
      method,
      branch: typeof merged.branch === "string" ? merged.branch : "",
    };
  }

  // ---------- Direct GitHub REST fallback ----------
  // The broker performs the operations-contract check before approval and
  // again before merge, using the base branch contract. Only the standalone
  // fallback needs the in-MCP check at the PR head.
  await assertAgentMayMerge(cfg, repo, number);

  const readView = async (): Promise<PrView> => {
    const result = await githubJson<GitHubPull>(
      "GET",
      `/repos/${repo}/pulls/${number}`,
      {
        action: `读取 PR #${number}`,
        errorCode: "pr-not-found",
        tokenConfig: cfg,
      }
    );
    const pr = result.data ?? {};
    return {
      number: typeof pr.number === "number" ? pr.number : number,
      isDraft: pr.draft === true,
      state: pullState(pr),
      headRefName: typeof pr.head?.ref === "string" ? pr.head.ref : "",
      headSha: typeof pr.head?.sha === "string" ? pr.head.sha : "",
      nodeId: typeof pr.node_id === "string" ? pr.node_id : "",
      mergeStateStatus: pullMergeState(pr),
    };
  };

  let view: PrView;
  try {
    view = await readView();
  } catch (err) {
    throw new GithubRefusedError(
      "pr-not-found",
      `无法读取 PR #${number}：${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (view.state !== "OPEN") {
    throw new GithubRefusedError("pr-not-open", `PR #${number} 状态是 ${view.state}，只能合并 open 的 PR`);
  }
  if (view.isDraft) {
    // See the note above: consent is the host prompt, and a draft is only a
    // review-state flag on the same PR. REST has no "ready" field; the
    // GraphQL mutation is the only way to flip it.
    if (!view.nodeId) {
      throw new GithubRefusedError(
        "pr-ready-failed",
        `PR #${number} 缺少 node_id，无法把草稿标记为可评审`
      );
    }
    await githubRequest("POST", "/graphql", {
      action: `把草稿 PR #${number} 标记为可评审`,
      errorCode: "pr-ready-failed",
      tokenConfig: cfg,
      body: {
        query:
          "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }",
        variables: { id: view.nodeId },
      },
    });
    view = await readView();
  }
  if (!view.headRefName.startsWith(cfg.branchPrefix)) {
    throw new GithubRefusedError(
      "pr-out-of-scope",
      `PR #${number} 的头分支是 ${view.headRefName}，本插件只合并 ${cfg.branchPrefix}* 分支的 PR。`
    );
  }

  let status = view.mergeStateStatus ?? "UNKNOWN";
  // GitHub recomputes mergeability after a state change; a couple of reads
  // are cheaper for the caller than a confusing "UNKNOWN" refusal.
  for (let attempt = 0; attempt < 5 && status === "UNKNOWN"; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    view = await readView();
    status = view.mergeStateStatus ?? "UNKNOWN";
  }

  if (status !== "CLEAN") {
    throw new GithubRefusedError(
      "not-mergeable",
      `PR #${number} 的 mergeStateStatus 是 ${status}，不是 CLEAN —— 以 GitHub 的分支保护结论为准` +
        `（BLOCKED 通常表示检查未通过或缺少 review，DIRTY 表示有冲突，UNKNOWN 表示 GitHub 还在计算）。`
    );
  }

  const mergeBody: Record<string, unknown> = {
    merge_method: method,
    sha: view.headSha,
  };
  if (typeof input.commit_title === "string" && input.commit_title.trim() !== "") {
    mergeBody.commit_title = input.commit_title.trim();
  }
  const merged = await githubRequest(
    "PUT",
    `/repos/${repo}/pulls/${number}/merge`,
    {
      action: `合并 PR #${number}`,
      errorCode: "merge-failed",
      allowErrorStatuses: [405, 409],
      tokenConfig: cfg,
      body: mergeBody,
    }
  );
  if (!merged.ok) {
    throw new GithubRefusedError(
      "not-mergeable",
      `GitHub 拒绝合并 PR #${number}（HTTP ${merged.status}）：${describeGitHubError(merged.text)}`
    );
  }
  return { number, merged: true, method, branch: view.headRefName };
}
