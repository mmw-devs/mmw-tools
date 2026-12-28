/**
 * Per-call correlation context for mmw-tools requests.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export interface RunContext {
  /** `run_<uuid>` — opaque, safe to log. */
  runId: string;
  /** Canonical operation id or public tool name, when known. */
  tool?: string;
}

const storage = new AsyncLocalStorage<RunContext>();

export function newRunId(): string {
  return `run_${randomUUID()}`;
}

export function runWithRunId<T>(runId: string, fn: () => T, tool?: string): T {
  return storage.run({ runId, tool }, fn);
}

export function currentRunContext(): RunContext | undefined {
  return storage.getStore();
}

export function currentRunId(): string | undefined {
  return storage.getStore()?.runId;
}
