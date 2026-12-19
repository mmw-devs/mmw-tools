/**
 * dsh-mmw-tools MCP server — pr_list tool.
 *
 * Lists pull requests on the bound repository. Lower-priority tool;
 * output is structured and goes through redactTokens before return.
 */
import { redactTokens, GithubRefusedError, } from "../guard.js";
import { brokerRead, brokerReadEnabled } from "../broker-read.js";
import { githubJson, pullMergeState, pullState, } from "../github-rest.js";
import { derivePrStatus } from "./review-types.js";
export async function prList(input, cfg) {
    const state = input.state ?? "open";
    const base = input.base ?? cfg.baseBranch;
    if (brokerReadEnabled({ brokerUrl: cfg.brokerUrl ?? "", writeAuthFile: cfg.writeAuthFile ?? "" })) {
        const data = await brokerRead({ brokerUrl: cfg.brokerUrl ?? "", writeAuthFile: cfg.writeAuthFile ?? "" }, "/v1/read/pulls", {
            repo: `${cfg.repoOwner}/${cfg.repoName}`,
            state,
            base,
        });
        return { items: mapBrokerRows(Array.isArray(data.items) ? data.items : []) };
    }
    const query = new URLSearchParams({
        state,
        base,
        per_page: "100",
    });
    const result = await githubJson("GET", `/repos/${cfg.repoOwner}/${cfg.repoName}/pulls?${query.toString()}`, {
        action: "列出 PR",
        errorCode: "pr-list-failed",
        tokenConfig: cfg,
    });
    if (result.data === null || !Array.isArray(result.data)) {
        throw new GithubRefusedError("pr-list-malformed", "GitHub 返回了无法解析的 PR 列表");
    }
    return { items: mapRestRows(result.data) };
}
/** GitHub REST pulls rows, mapped to the same shape as the broker rows. */
function mapRestRows(rows) {
    const items = [];
    for (const row of rows) {
        if (typeof row !== "object" || row === null)
            continue;
        const pr = row;
        const state = pullState(pr);
        items.push({
            number: typeof pr.number === "number" ? pr.number : 0,
            status: derivePrStatus({
                state,
                draft: pr.draft === true,
                mergeState: pullMergeState(pr),
            }),
            title: redactTokens(typeof pr.title === "string" ? pr.title : ""),
            state,
            head_branch: typeof pr.head?.ref === "string" ? pr.head.ref : "",
            base_branch: typeof pr.base?.ref === "string" ? pr.base.ref : "",
            url: typeof pr.html_url === "string" ? pr.html_url : "",
            created_at: typeof pr.created_at === "string" ? pr.created_at : "",
        });
    }
    return items;
}
/** GitHub REST rows, mapped to the same shape as the broker rows. */
function mapBrokerRows(rows) {
    const items = [];
    for (const row of rows) {
        if (typeof row !== "object" || row === null)
            continue;
        const r = row;
        const head = (r.head ?? {});
        const base = (r.base ?? {});
        const state = typeof r.state === "string" ? r.state : "UNKNOWN";
        const reviewState = r.review_state;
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
                ? { review_identity: r.review_identity }
                : {}),
        });
    }
    return items;
}
