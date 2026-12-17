/** Derive the human-facing state of a PR from GitHub, mergeability and review state. */
export function derivePrStatus(input) {
    const state = input.state.toUpperCase();
    if (input.merged || state === "MERGED")
        return "已合并";
    if (state === "CLOSED")
        return "已关闭";
    if (input.draft)
        return "草稿";
    if (input.reviewState) {
        const reviewStatus = input.reviewState.status ??
            (input.reviewState.changes_requested.length > 0
                ? "changes_requested"
                : input.reviewState.approved
                    ? "approved"
                    : "pending");
        if (reviewStatus === "changes_requested")
            return "需修改";
        if (reviewStatus === "pending")
            return "待审";
        return String(input.mergeState ?? "").toUpperCase() === "CLEAN" ? "可合并" : "已批准";
    }
    return String(input.mergeState ?? "").toUpperCase() === "CLEAN" ? "可合并" : "待审";
}
