/**
 * Single source of truth for token-shape detection, redaction, and
 * lightweight path containment checks.
 *
 * Unifies the previously duplicated host `src/util/redaction.ts` and
 * `mcp-server/src/guard.ts` token regexes.
 */
import path from "node:path";

const TOKEN_BLACKLIST = [
  // GitHub classic PAT (gho_, ghp_, ghu_, ghs_, ghr_)
  /\bgh[oprsu]_[A-Za-z0-9]{20,}\b/g,
  // GitHub fine-grained PAT
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  // Bearer / token / key / secret / password forms with separator or bare value
  /\b(access_token|authorization|bearer|api[-_]?key|client[-_]?secret|secret|password)\s*[:=]\s*["']?[A-Za-z0-9._-]+/gi,
  /\b(bearer|token|key|secret)\s+["']?[A-Za-z0-9_.-]{16,}/gi,
];

/** Detect token-shaped substrings. */
export function detectTokens(s: string): string[] {
  const hits: string[] = [];
  for (const re of TOKEN_BLACKLIST) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s)) !== null) {
      hits.push(m[0]);
    }
  }
  return hits;
}

/** Soft-redact tokens in logs, excerpts, or display strings. */
export function redactTokens(s: string): string {
  let out = s;
  for (const re of TOKEN_BLACKLIST) {
    out = out.replace(re, "[REDACTED]");
  }
  return out;
}

/**
 * Recursively redact every string inside a structured value.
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

/** Refuse if any token-shaped substring is present. */
export function assertNoTokens(s: string, fieldName: string): void {
  const hits = detectTokens(s);
  if (hits.length > 0) {
    throw new Error(
      `${fieldName} contains token-shaped substrings: ${hits
        .slice(0, 3)
        .map((h) => JSON.stringify(h))
        .join(", ")}${hits.length > 3 ? ` (+${hits.length - 3} more)` : ""}`
    );
  }
}

/**
 * Lightweight path safety for files inside a known working directory.
 * Refuses absolute paths, `..` segments, and NUL bytes.
 */
export function assertInsideRepo(
  input: string,
  repoRoot: string,
  fieldName: string
): void {
  if (typeof input !== "string" || input.length === 0) {
    throw new Error(`${fieldName} must be a non-empty path`);
  }
  if (input.includes("\0")) {
    throw new Error(`${fieldName} contains NUL byte`);
  }
  if (path.isAbsolute(input)) {
    throw new Error(`${fieldName} must be relative, got ${input}`);
  }
  const absolute = path.resolve(repoRoot, input);
  const rel = path.relative(repoRoot, absolute);
  const inside =
    rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
  if (!inside) {
    throw new Error(
      `${fieldName} resolves to ${absolute} which is outside ${repoRoot}`
    );
  }
}
