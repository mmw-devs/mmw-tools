/**
 * Canonical confirmation parameter hash shared between `packages/core` and
 * `mmw-tools-broker` so a confirmation approved by a human in the browser
 * cannot be replayed for different operation arguments.
 */
import { createHash } from "node:crypto";
function canonicalJson(value) {
    if (Array.isArray(value))
        return `[${value.map(canonicalJson).join(",")}]`;
    if (value && typeof value === "object") {
        const record = value;
        const keys = Object.keys(record).sort();
        return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
    }
    return JSON.stringify(value);
}
export function computeConfirmParamsHash(operationId, params = {}) {
    let normalized;
    if (operationId === "race-ops.pr_merge") {
        normalized = {
            commit_title: String(params.commit_title ?? params.commitTitle ?? ""),
            merge_method: String(params.merge_method ?? params.mergeMethod ?? "squash"),
            pr_number: Number(params.pr_number ?? params.prNumber),
        };
    }
    else if (operationId === "race-ops.pr_close") {
        normalized = {
            pr_number: Number(params.pr_number ?? params.prNumber),
        };
    }
    else if (operationId === "race-ops.pr_review") {
        normalized = {
            message: String(params.message ?? ""),
            pr_number: Number(params.pr_number ?? params.prNumber),
            verdict: String(params.verdict ?? ""),
        };
    }
    else {
        normalized = params ?? {};
    }
    return createHash("sha256").update(canonicalJson(normalized)).digest("hex");
}
