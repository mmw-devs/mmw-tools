/**
 * Append-only, bounded, redacted-by-construction JSONL audit trail.
 */
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";

import type { LoggerPort } from "../ports/index.js";
import { resolveDataDir } from "./data-dir.js";
import { redactDeep, redactTokens } from "./redaction.js";

export { redactDeep };

/** Default audit file location. Overridable via env or explicit `dataDir`. */
export function auditPath(dataDir?: string): string {
  const override = process.env.DSH_GITHUB_ENGINEER_AUDIT;
  if (override !== undefined && override !== "") return override;
  return path.join(resolveDataDir({ dataDir }), "dsh-mmw-tools-audit.jsonl");
}

/** Rotate once the live file passes this size. */
export const MAX_BYTES = 1024 * 1024; // 1 MiB

export type AuditEventKind =
  | "mmw_tools_run_start"
  | "mmw_tools_run_created"
  | "effect_registered"
  | "route_registered"
  | "gate_decision"
  | "confirmation_decision"
  | "tool_call"
  | "refused";

export interface AuditEvent {
  kind: AuditEventKind;
  [field: string]: unknown;
}

export interface AuditLogger {
  /** Append one event. Never throws. */
  record(event: AuditEvent): Promise<void>;
}

export interface AuditConfig {
  file: string;
  maxBytes: number;
  warn: (message: string) => void;
}

export function createAuditLogger(cfg: AuditConfig): AuditLogger {
  let warned = false;

  async function rotateIfNeeded(): Promise<void> {
    try {
      const info = await stat(cfg.file);
      if (info.size < cfg.maxBytes) return;
      await rename(cfg.file, `${cfg.file}.1`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  return {
    async record(event: AuditEvent): Promise<void> {
      try {
        const line =
          JSON.stringify({
            ...(redactDeep(event) as Record<string, unknown>),
            at: new Date().toISOString(),
          }) + "\n";
        await mkdir(path.dirname(cfg.file), { recursive: true });
        await rotateIfNeeded();
        await appendFile(cfg.file, line, { encoding: "utf8", mode: 0o600 });
      } catch (err) {
        if (!warned) {
          warned = true;
          cfg.warn(
            `mmw-tools: audit write failed (${cfg.file}): ${
              err instanceof Error ? err.message : String(err)
            } — further audit failures are silent`
          );
        }
      }
    },
  };
}

export function createRedactingLogger(base: LoggerPort): LoggerPort {
  return {
    info: (m) => base.info(redactTokens(String(m))),
    warn: (m) => base.warn(redactTokens(String(m))),
    error: (m) => base.error(redactTokens(String(m))),
  };
}
