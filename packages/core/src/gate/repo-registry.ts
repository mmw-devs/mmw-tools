/**
 * Session-level repository registry.
 */
export interface RepoEntry {
  /** Canonical `owner/name`, lower-case. */
  key: string;
  owner: string;
  name: string;
  baseBranch: string;
  branchPrefix: string;
  allowlistPaths: string[];
  denylistPaths: string[];
  workingDir: string;
  tokenFile: string;
  repoUrl: string;
  preflight: { cmd: string; timeoutSeconds: number };
  bootstrap: { cmd: string; whenMissing: string; timeoutSeconds: number };
  prDefaultDraft?: boolean;
}

export function repoKey(owner: string, name: string): string {
  return `${owner}/${name}`.toLowerCase();
}

export class RepoRegistry {
  private readonly byKey = new Map<string, RepoEntry>();
  private readonly selected = new Map<string, string>();
  defaultKey: string;

  constructor(entries: RepoEntry[], defaultKey: string) {
    for (const entry of entries) {
      this.byKey.set(entry.key, entry);
    }
    this.defaultKey = defaultKey;
  }

  get size(): number {
    return this.byKey.size;
  }

  keys(): string[] {
    return [...this.byKey.keys()];
  }

  normalize(input: string): string | null {
    const trimmed = input.trim().replace(/^\/+|\/+$/g, "");
    const parts = trimmed.split("/");
    if (parts.length !== 2 || parts[0].length === 0 || parts[1].length === 0) return null;
    const key = repoKey(parts[0], parts[1]);
    return this.byKey.has(key) ? key : null;
  }

  entry(key: string): RepoEntry | undefined {
    return this.byKey.get(key);
  }

  selectedBy(sessionId: string): string | undefined {
    return this.selected.get(sessionId);
  }

  select(
    sessionId: string,
    input: string
  ): { ok: true; key: string } | { ok: false; reason: string } {
    const key = this.normalize(input);
    if (!key) {
      return {
        ok: false,
        reason: `未知仓库 ${JSON.stringify(input)}；可用仓库：${this.keys().join(", ")}`,
      };
    }
    const current = this.selected.get(sessionId);
    if (current && current !== key) {
      return {
        ok: false,
        reason: `本会话已选择 ${current}，不能再切换到 ${key}；新会话请重新选择`,
      };
    }
    this.selected.set(sessionId, key);
    return { ok: true, key };
  }

  entries(): RepoEntry[] {
    return [...this.byKey.values()];
  }

  replace(entries: RepoEntry[], defaultKey: string): void {
    this.byKey.clear();
    for (const entry of entries) this.byKey.set(entry.key, entry);
    this.defaultKey = defaultKey;
  }

  update(key: string, entry: RepoEntry): void {
    if (!this.byKey.has(key)) throw new Error(`未知仓库：${key}`);
    this.byKey.set(key, entry);
  }

  clear(): void {
    this.selected.clear();
  }
}
