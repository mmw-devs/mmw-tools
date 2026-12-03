/**
 * dsh-mmw-tools — audit trail (host-side).
 *
 * Records what the plugin did, when, and with what outcome, into an
 * append-only JSONL file at `~/.dsh/dsh-mmw-tools-audit.jsonl`
 * (mode 0600). Every string field passes through `redactTokens` before
 * it is written, so a token that slips into a commit message or a
 * branch name never lands on disk.
 *
 * Design constraints:
 *
 *   - **Never blocks the caller.** If the audit write fails (disk full,
 *     permission denied), we log a warning through the supplied logger
 *     and continue. An audit trail is valuable, but refusing to work
 *     because the trail is unwritable is worse.
 *   - **Bounded on disk.** Rotates to `<file>.1` once the live file
 *     exceeds `MAX_BYTES`, so a long-running session cannot fill the
 *     disk.
 *   - **Redacted by construction.** Callers pass structured fields;
 *     the writer stringifies + redacts. There is no "raw" escape hatch.
 */
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";
import { pluginDataDir } from "./data-dir.js";

import { redactTokens } from "./redaction.js";

/** Default audit file location. Overridable via env for tests. */
export function auditPath(): string {
  const override = process.env.DSH_GITHUB_ENGINEER_AUDIT;
  if (override !== undefined && override !== "") return override;
  return path.join(pluginDataDir(), "dsh-mmw-tools-audit.jsonl");
}

/** Rotate once the live file passes this size. */
export const MAX_BYTES = 1024 * 1024; // 1 MiB

export type AuditEventKind =
  | "mmw_tools_run_start"
  | "mmw_tools_run_created"
  | "effect_registered"
  | "route_registered"
  | "gate_decision"
  | "refused";

export interface AuditEvent {
  /** Event discriminator. */
  kind: AuditEventKind;
  /** Free-form fields; values are redacted before writing. */
  [field: string]: unknown;
}

export interface AuditLogger {
  /** Append one event. Never throws. */
  record(event: AuditEvent): Promise<void>;
}

export interface AuditConfig {
  /** Absolute path of the live JSONL file. */
  file: string;
  /** Rotate at this many bytes. */
  maxBytes: number;
  /** Fallback logger for write failures. */
  warn: (message: string) => void;
}

/**
 * Redact every string inside a value, recursively. Arrays and plain
 * objects are walked; everything else passes through. This is what
 * makes "redacted by construction" true for structured events.
 */
export function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[depth-limit]";
  if (typeof value === "string") return redactTokens(value);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactDeep(v, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Create the audit logger. Returns a handle whose `record` is
 * fire-and-forget-safe: it resolves even when the write failed.
 */
export function createAuditLogger(cfg: AuditConfig): AuditLogger {
  let warned = false;

  async function rotateIfNeeded(): Promise<void> {
    try {
      const info = await stat(cfg.file);
      if (info.size < cfg.maxBytes) return;
      await rename(cfg.file, `${cfg.file}.1`);
    } catch (err) {
      // Missing file is the normal first-write path.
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
        // Never let auditing break the plugin. Warn once so the operator
        // sees a single diagnostic instead of one per event.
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

/**
 * Wrap a DSH logger so every message is token-redacted on the way out.
 * The plugin logs branch names, PR titles, and preflight stderr; any of
 * those could carry a token the user pasted in.
 */
export function createRedactingLogger(base: {
  info: (m: string) => void;
  warn: (m: string) => void;
  error: (m: string) => void;
}): {
  info: (m: string) => void;
  warn: (m: string) => void;
  error: (m: string) => void;
} {
  return {
    info: (m) => base.info(redactTokens(String(m))),
    warn: (m) => base.warn(redactTokens(String(m))),
    error: (m) => base.error(redactTokens(String(m))),
  };
}
