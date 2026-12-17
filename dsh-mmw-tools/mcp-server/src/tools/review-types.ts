/** Review checklist state returned by the broker for content PRs. */
export interface ReviewRecordSummary {
  event_id: string;
  reviewer_id: string;
  reviewer_name: string;
  verdict: "approve" | "request_changes";
  head_sha: string;
  created_at: string;
  url: string;
  source: "review" | "comment";
}

export type ReviewStatus = "pending" | "changes_requested" | "approved";

export interface ReviewState {
  head_sha: string;
  /** Explicit review state machine value; older brokers omit this field. */
  status?: ReviewStatus;
  approved: boolean;
  approvals: ReviewRecordSummary[];
  changes_requested: ReviewRecordSummary[];
  latest: ReviewRecordSummary[];
  error?: string;
}

export interface ReviewIdentity {
  member_id: string;
  member_name: string;
  repo: string;
  head_branch: string;
}

export type PrStatus =
  | "待审"
  | "需修改"
  | "已批准"
  | "可合并"
  | "已合并"
  | "已关闭"
  | "草稿";

/** Derive the human-facing state of a PR from GitHub, mergeability and review state. */
export function derivePrStatus(input: {
  state: string;
  draft?: boolean;
  mergeState?: string;
  reviewState?: ReviewState;
  merged?: boolean;
}): PrStatus {
  const state = input.state.toUpperCase();
  if (input.merged || state === "MERGED") return "已合并";
  if (state === "CLOSED") return "已关闭";
  if (input.draft) return "草稿";
  if (input.reviewState) {
    const reviewStatus =
      input.reviewState.status ??
      (input.reviewState.changes_requested.length > 0
        ? "changes_requested"
        : input.reviewState.approved
          ? "approved"
          : "pending");
    if (reviewStatus === "changes_requested") return "需修改";
    if (reviewStatus === "pending") return "待审";
    return String(input.mergeState ?? "").toUpperCase() === "CLEAN" ? "可合并" : "已批准";
  }
  return String(input.mergeState ?? "").toUpperCase() === "CLEAN" ? "可合并" : "待审";
}
