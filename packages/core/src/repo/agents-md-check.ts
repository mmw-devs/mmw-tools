/**
 * AGENTS.md drift detection.
 */
const AGENTS_MD_TIMEOUT_MS = 10_000;

export interface RepoBindingLike {
  owner: string;
  name: string;
  branchPrefix: string;
  allowlistPaths: string[];
  preflight?: { cmd?: string };
}

export interface AgentsMdCheck {
  ok: boolean;
  unavailable: boolean;
  details: Array<{ label: string; passed: boolean; observed: string }>;
  summary: string;
}

export function checkAgentsMd(binding: RepoBindingLike, agentsMd: string): AgentsMdCheck {
  const details: AgentsMdCheck["details"] = [];

  for (const targetPath of binding.allowlistPaths) {
    const observed = agentsMd.includes(targetPath);
    details.push({
      label: `allowlist contains "${targetPath}"`,
      passed: observed,
      observed: observed ? "yes" : "no",
    });
  }

  const prefixNeedle = binding.branchPrefix.replace(/\/$/, "");
  const prefixSeen =
    agentsMd.includes(prefixNeedle) ||
    agentsMd.includes("`" + prefixNeedle + "`");
  details.push({
    label: `branch prefix "${prefixNeedle}" mentioned`,
    passed: prefixSeen,
    observed: prefixSeen ? "yes" : "no",
  });

  if (binding.preflight?.cmd) {
    const cmd = binding.preflight.cmd;
    const seen = agentsMd.includes(cmd);
    details.push({
      label: `preflight "${cmd}" mentioned`,
      passed: seen,
      observed: seen ? "yes" : "no",
    });
  }

  const failed = details.filter((d) => !d.passed);
  const ok = failed.length === 0;
  const summary = ok
    ? `AGENTS.md drift check: OK (${details.length} fingerprints matched).`
    : `AGENTS.md drift check: ${failed.length}/${details.length} fingerprints mismatch — review docs/OPERATIONS-SYNC.md: ${failed
        .map((f) => f.label)
        .join("; ")}`;

  return { ok, unavailable: false, details, summary };
}

export async function fetchAgentsMd(
  owner: string,
  name: string,
  branch: string,
  token: string | null
): Promise<string | null> {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/AGENTS.md?ref=${encodeURIComponent(branch)}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "mmw-tools",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(AGENTS_MD_TIMEOUT_MS) });
    if (!res.ok) return null;
    const data = (await res.json()) as { content?: string; encoding?: string };
    if (!data.content || data.encoding !== "base64") return null;
    return Buffer.from(data.content, "base64").toString("utf8");
  } catch {
    return null;
  }
}
