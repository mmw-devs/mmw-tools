/**
 * Contract gate for `pr_merge`.
 */
export interface ContractLevel {
  agentMerge?: boolean;
  label?: string;
}

export interface ContractCommand {
  id?: string;
  level?: string;
}

export interface OpsContract {
  levels?: Record<string, ContractLevel>;
  domains?: Array<{ commands?: ContractCommand[] }>;
}

export interface MergeVerdict {
  allowed: boolean;
  reason: string;
}

export function extractCommands(message: string): string[] {
  const ids: string[] = [];
  if (typeof message !== "string" || message.length === 0) return ids;

  const fence = /(?:^|\n)[ \t]*(`{3,}|~{3,})[ \t]*json[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\1[ \t]*(?=\r?\n|$)/g;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(message)) !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[2]);
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const command = (parsed as Record<string, unknown>).command;
    if (typeof command === "string" && command.trim() !== "") ids.push(command.trim());
  }
  return ids;
}

export function levelIndex(contract: OpsContract): Map<string, string> {
  const index = new Map<string, string>();
  for (const domain of contract.domains ?? []) {
    for (const command of domain.commands ?? []) {
      if (typeof command.id === "string" && typeof command.level === "string") {
        index.set(command.id, command.level);
      }
    }
  }
  return index;
}

export function evaluateMergeContract(
  contract: OpsContract,
  commandIds: string[]
): MergeVerdict {
  if (commandIds.length === 0) {
    return {
      allowed: false,
      reason: "PR 提交信息里没有 op-log 的 command 字段，无法确认操作级别",
    };
  }

  const index = levelIndex(contract);
  const levels = contract.levels ?? {};

  for (const id of commandIds) {
    const level = index.get(id);
    if (!level) {
      return {
        allowed: false,
        reason: `command ${JSON.stringify(id)} 不在 contract/operations.json 中`,
      };
    }
    const definition = levels[level];
    if (!definition || typeof definition.agentMerge !== "boolean") {
      return {
        allowed: false,
        reason: `契约没有为级别 ${JSON.stringify(level)} 声明 agentMerge`,
      };
    }
    if (definition.agentMerge !== true) {
      return {
        allowed: false,
        reason: `command ${JSON.stringify(id)} 属于 ${level}，agentMerge=false —— 该级别只能由人工在 PR 平台合并`,
      };
    }
  }

  return { allowed: true, reason: "" };
}
