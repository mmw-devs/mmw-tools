/**
 * DSH `tools/pre-execute` adapter over the core `PolicyGate`.
 *
 * Operation mapping and `requiresConfirmation` come directly from the
 * generated contract catalog in `@mmw-devs/mmw-tools-core`; this file never
 * maintains a second TOOL_MAP or hardcoded confirmation list.
 */
import { CONTRACT_OPERATIONS, PolicyGate, isMmwToolName, newRunId, resolveOperation, runWithRunId, } from "../core/index.js";
export { PolicyGate, isMmwToolName as isMmwTool };
/**
 * Derived read-only map kept for callers/tests inspecting contract mappings.
 * Source of truth is `CONTRACT_OPERATIONS` (generated from `contracts/tools.json`).
 */
export const TOOL_MAP = Object.freeze(Object.fromEntries(CONTRACT_OPERATIONS.map((op) => [
    op.publicName,
    {
        toolId: op.toolId,
        operationId: op.fullId,
        risk: op.risk,
        ...(op.always ? { always: true } : {}),
        ...(op.requiresConfirmation ? { requiresConfirmation: true } : {}),
    },
])));
function sessionIdOf(exec) {
    const id = exec.agent?.id;
    return typeof id === "string" && id.length > 0 ? id : undefined;
}
function confirmationMessage(name) {
    if (name.endsWith("pr_merge")) {
        return "即将合并一个 PR（会写入主分支）。是否确认？这一步必须由你本人同意，agent 不能自行决定。";
    }
    if (name.endsWith("pr_close")) {
        return "即将关闭一个 PR（不合并）。是否确认？这一步必须由你本人同意。";
    }
    if (name.endsWith("pr_review")) {
        return "即将以你的飞书身份向 PR 记录审核结论。是否确认？这一步必须由你本人同意。";
    }
    return `即将执行需要人工确认的操作 ${name}。是否确认？`;
}
/**
 * Install the DSH `tools/pre-execute` waterfall listener for both policy checks
 * and native `{ kind: "ask" }` confirmation prompts.
 */
export function installToolGate(ctx, opts) {
    const on = ctx.on;
    if (typeof on !== "function") {
        opts.logger.warn("mmw-tools: tools/pre-execute unavailable; Feishu gate and confirmation prompts are NOT installed");
        return () => { };
    }
    try {
        const disposer = on.call(ctx, "tools/pre-execute", async (exec, next) => {
            const name = typeof exec?.name === "string" ? exec.name : "";
            if (name.length > 0 && (opts.gate.sessionWide || isMmwToolName(name))) {
                const runId = newRunId();
                return runWithRunId(runId, async () => {
                    const decision = await opts.gate.check(name, sessionIdOf(exec));
                    if (!decision.ok) {
                        opts.onEvent?.({
                            kind: "gate_decision",
                            runId,
                            tool: name,
                            decision: "deny",
                            reason: decision.reason,
                        });
                        return { kind: "deny", reason: decision.reason };
                    }
                    const needsConfirm = typeof opts.gate.requiresConfirmation === "function"
                        ? opts.gate.requiresConfirmation(name)
                        : resolveOperation(name)?.requiresConfirmation === true;
                    if (needsConfirm) {
                        opts.onEvent?.({
                            kind: "gate_decision",
                            runId,
                            tool: name,
                            decision: "ask",
                        });
                        return {
                            kind: "ask",
                            reason: confirmationMessage(name),
                        };
                    }
                    opts.onEvent?.({
                        kind: "gate_decision",
                        runId,
                        tool: name,
                        decision: "allow",
                    });
                    return next();
                }, name);
            }
            return next();
        });
        return typeof disposer === "function" ? disposer : () => { };
    }
    catch (err) {
        opts.logger.warn(`mmw-tools: failed to install tool gate: ${err instanceof Error ? err.message : String(err)}`);
        return () => { };
    }
}
