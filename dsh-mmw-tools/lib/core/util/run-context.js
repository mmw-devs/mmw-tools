/**
 * Per-call correlation context for mmw-tools requests.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
const storage = new AsyncLocalStorage();
export function newRunId() {
    return `run_${randomUUID()}`;
}
export function runWithRunId(runId, fn, tool) {
    return storage.run({ runId, tool }, fn);
}
export function currentRunContext() {
    return storage.getStore();
}
export function currentRunId() {
    return storage.getStore()?.runId;
}
