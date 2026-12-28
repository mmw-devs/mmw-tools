import { GithubRefusedError } from "../guard.js";
import { brokerWrite, brokerWriteEnabled } from "../broker-write.js";
import type { ReviewIdentity, ReviewState } from "./review-types.js";

export interface PrReviewInput {
  pr_number: number;
  verdict: "approve" | "request_changes";
  message?: string;
}

export interface PrReviewConfig {
  repo?: string;
  workingDir: string;
  repoOwner: string;
  repoName: string;
  brokerUrl?: string;
  writeAuthFile?: string;
  requireBrokerWrites?: boolean;
  confirmationId?: string;
}

export interface PrReviewResult {
  repository: string;
  pr_number: number;
  head_sha: string;
  verdict: "approve" | "request_changes";
  reviewer: { id: string; name: string };
  review_url: string | null;
  comment_url: string | null;
  review_state: ReviewState;
  review_identity?: ReviewIdentity;
  idempotent: boolean;
}

export async function prReview(
  input: PrReviewInput,
  cfg: PrReviewConfig
): Promise<PrReviewResult> {
  const number = input.pr_number;
  if (!Number.isInteger(number) || number <= 0) {
    throw new GithubRefusedError(
      "bad-pr-number",
      `pr_number 必须是正整数，收到 ${String(input.pr_number)}`
    );
  }
  if (input.verdict !== "approve" && input.verdict !== "request_changes") {
    throw new GithubRefusedError("bad-verdict", "verdict 必须是 approve 或 request_changes");
  }
  const brokerCfg = {
    brokerUrl: cfg.brokerUrl ?? "",
    writeAuthFile: cfg.writeAuthFile ?? "",
    requireBrokerWrites: cfg.requireBrokerWrites,
  };
  if (!brokerWriteEnabled(brokerCfg)) {
    throw new GithubRefusedError(
      "identity-required",
      "记录审核必须通过启用了飞书身份校验的 mmw-tools broker；当前仓库没有可用的 broker 写入配置。"
    );
  }
  return brokerWrite<PrReviewResult>(brokerCfg, "/v1/write/pr_review", {
    pr_number: number,
    verdict: input.verdict,
    message: input.message ?? "",
    repo: cfg.repo,
    ...(cfg.confirmationId ? { confirmation_id: cfg.confirmationId } : {}),
  });
}
