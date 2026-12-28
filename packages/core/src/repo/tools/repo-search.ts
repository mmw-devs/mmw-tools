import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { GithubRefusedError, LIMITS, redactTokens } from "../guard.js";

const execFileAsync = promisify(execFile);

export interface RepoSearchInput {
  query: string;
  glob?: string;
  max_results?: number;
}

export interface RepoSearchHit {
  path: string;
  line: number;
  snippet: string;
}

export interface RepoSearchOutput {
  hits: RepoSearchHit[];
  truncated: boolean;
}

export interface RepoSearchConfig {
  workingDir: string;
}

const DANGEROUS_QUERY_PATTERNS = [/^!/, /\0/, /--/];

export async function repoSearch(
  input: RepoSearchInput,
  cfg: RepoSearchConfig
): Promise<RepoSearchOutput> {
  if (typeof input.query !== "string" || input.query.length === 0) {
    throw new GithubRefusedError("query-required", "query is required");
  }
  for (const re of DANGEROUS_QUERY_PATTERNS) {
    if (re.test(input.query)) {
      throw new GithubRefusedError(
        "query-dangerous",
        `query contains forbidden pattern: ${re.source}`
      );
    }
  }

  if (typeof input.glob === "string" && input.glob.length > 0 && input.glob.includes("..")) {
    throw new GithubRefusedError(
      "glob-traversal",
      `glob must not contain '..' segments: ${input.glob}`
    );
  }

  let maxResults: number = LIMITS.SEARCH_RESULTS_DEFAULT;
  if (typeof input.max_results === "number" && input.max_results > 0) {
    maxResults = Math.min(input.max_results, LIMITS.SEARCH_RESULTS_HARD_CAP);
  }

  const args = [
    "grep",
    "--line-number",
    "--no-color",
    "--extended-regexp",
    "-I",
    "-e",
    input.query,
  ];
  if (input.glob && input.glob.length > 0) {
    args.push("--", input.glob);
  }

  let stdout = "";
  try {
    const result = await execFileAsync("git", args, {
      cwd: cfg.workingDir,
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    stdout = result.stdout;
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: string | number;
    };
    if (String(e.code) === "1" && (e.stdout ?? "").length === 0) {
      return { hits: [], truncated: false };
    }
    throw new GithubRefusedError(
      "search-failed",
      `git grep failed: ${e.stderr ?? e.message ?? String(e)}`
    );
  }

  const hits: RepoSearchHit[] = [];
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) continue;
    const match = line.match(/^(.*?):(\d+):(.*)$/);
    if (!match) continue;
    const [, filePath, lineNo, snippet] = match;
    hits.push({
      path: filePath,
      line: Number(lineNo),
      snippet: redactTokens(snippet),
    });
    if (hits.length >= maxResults) break;
  }

  return { hits, truncated: hits.length >= maxResults };
}
