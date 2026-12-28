/**
 * DSH workspace guard adapter over core `isInsidePath` and `WorkspaceMode`.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import {
  isInsidePath,
  isMmwToolName,
  type WorkspaceMode,
} from "@mmw-devs/mmw-tools-core";

export { isInsidePath };

export type WorkspaceVerdict = { ok: true } | { ok: false; reason: string };
export type UnavailablePolicy = "allow" | "deny";

const STATUS_TOOL = "mmw_tools_status";
const BOOTSTRAP_TOOL = "mcp__mmw-tools__repo_clone";
const SELECT_REPO_TOOL = "mcp__mmw-tools__select_repo";

export interface WorkspaceGuardOptions {
  roots: string[];
  enabled?: boolean;
  onUnavailable?: UnavailablePolicy;
  logger: { warn: (m: string) => void };
  modeOf?: (exec: unknown) => WorkspaceMode | undefined;
  workingDirectoryOf?: (exec: unknown) => string | undefined;
}

export function isBootstrapCall(
  name: string,
  cwd: string | undefined,
  roots: string[]
): boolean {
  if (name !== BOOTSTRAP_TOOL) return false;
  if (cwd === undefined || cwd.length === 0) return false;
  if (roots.length === 0) return false;
  const root = roots[0];
  if (isInsidePath(cwd, root)) return false;
  return !existsSync(path.join(root, ".git"));
}

export function shouldAllowWorkspace(
  cwd: string | undefined,
  roots: string[],
  onUnavailable: UnavailablePolicy = "deny"
): WorkspaceVerdict {
  if (cwd === undefined || cwd.length === 0) {
    return onUnavailable === "deny"
      ? {
          ok: false,
          reason:
            "mmw-tools: 无法确定当前会话的工作目录，已拒绝调用（workspaceGuard.onUnavailable = deny）",
        }
      : { ok: true };
  }
  if (roots.some((root) => isInsidePath(cwd, root))) return { ok: true };
  const allowed = roots.length > 0 ? roots.join(" 或 ") : "(未配置)";
  return {
    ok: false,
    reason: `mmw-tools 只在绑定仓库的工作区可用（当前会话目录：${cwd}；允许：${allowed}）`,
  };
}

function lookupService(scope: unknown, name: string): unknown {
  if (scope === undefined || scope === null) return undefined;
  const holder = scope as { get?: (service: string) => unknown } & Record<string, unknown>;
  if (typeof holder.get === "function") {
    try {
      const viaGet = holder.get(name);
      if (viaGet !== undefined && viaGet !== null) return viaGet;
    } catch {
      /* fall through */
    }
  }
  try {
    const direct = holder[name];
    if (direct !== undefined && direct !== null) return direct;
  } catch {
    /* unavailable */
  }
  return undefined;
}

function onceWarn(logger: { warn: (m: string) => void }): (m: string) => void {
  const seen = new Set<string>();
  return (message: string) => {
    if (seen.has(message)) return;
    seen.add(message);
    logger.warn(message);
  };
}

function makeWorkingDirectoryReader(
  ctx: unknown,
  logger: { warn: (m: string) => void }
): (exec: unknown) => string | undefined {
  const warn = onceWarn(logger);
  return (exec: unknown) => {
    const agent = (exec as { agent?: { ctx?: unknown; session?: unknown } } | undefined)?.agent;
    const session = agent?.session;
    if (session === undefined || session === null) return undefined;

    const service =
      lookupService(agent?.ctx, "workingDirectory") ?? lookupService(ctx, "workingDirectory");
    if (service === undefined) {
      warn("mmw-tools: 宿主未提供 workingDirectory 服务，工作区闸门无法判定（按 onUnavailable 处理）");
      return undefined;
    }
    const reader = service as { get?: (session: unknown) => unknown };
    if (typeof reader.get !== "function") {
      warn("mmw-tools: workingDirectory 服务没有 get(session)，工作区闸门无法判定");
      return undefined;
    }
    try {
      const value = reader.get(session);
      return typeof value === "string" && value.length > 0 ? value : undefined;
    } catch (err) {
      warn(`mmw-tools: 读取会话工作目录失败：${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  };
}

export function readSessionWorkingDirectory(ctx: unknown, exec: unknown): string | undefined {
  const agent = (exec as { agent?: { ctx?: unknown; session?: unknown } } | undefined)?.agent;
  const session = agent?.session;
  if (session === undefined || session === null) return undefined;
  const service =
    lookupService(agent?.ctx, "workingDirectory") ?? lookupService(ctx, "workingDirectory");
  if (service === undefined) return undefined;
  const reader = service as { get?: (session: unknown) => unknown };
  if (typeof reader.get !== "function") return undefined;
  try {
    const value = reader.get(session);
    return typeof value === "string" && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

export function installWorkspaceGuard(ctx: unknown, opts: WorkspaceGuardOptions): () => void {
  if (opts.enabled === false) return () => {};
  const onUnavailable: UnavailablePolicy = opts.onUnavailable ?? "deny";
  const on = (ctx as { on?: (event: string, fn: unknown) => unknown }).on;
  if (typeof on !== "function") {
    opts.logger.warn("mmw-tools: tools/pre-execute unavailable; the workspace guard is NOT installed");
    return () => {};
  }
  const cwdOf = opts.workingDirectoryOf ?? makeWorkingDirectoryReader(ctx, opts.logger);

  try {
    const disposer = on.call(
      ctx,
      "tools/pre-execute",
      async (exec: unknown, next: () => Promise<unknown>): Promise<unknown> => {
        const name = (exec as { name?: unknown } | undefined)?.name;
        if (typeof name !== "string" || !isMmwToolName(name)) return next();
        if (name === STATUS_TOOL || name === SELECT_REPO_TOOL) return next();

        if (opts.modeOf) {
          let mode: WorkspaceMode | undefined;
          try {
            mode = opts.modeOf(exec);
          } catch (err) {
            opts.logger.warn(
              `mmw-tools: workspace mode check failed: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
            return {
              kind: "deny",
              reason: "[mmw_route_denied] 无法确定当前工作区的 mmw-tools 状态，已拒绝调用。",
            };
          }
          if (mode === "managed") return next();
          if (mode === "bootstrap") {
            if (name === BOOTSTRAP_TOOL) return next();
            return {
              kind: "deny",
              reason: "[mmw_route_denied] 目标仓库尚未初始化；请先选择仓库并完成 checkout。",
            };
          }
          if (mode === "unmanaged") {
            return {
              kind: "deny",
              reason: "[mmw_route_denied] 本工作区不归 mmw-tools 管理，已拒绝调用。",
            };
          }
          if (mode === "mismatch") {
            return {
              kind: "deny",
              reason:
                "[mmw_route_denied] 当前工作区与 mmw-tools 的仓库配置不一致，已拒绝调用。请让用户确认仓库与规则文件。",
            };
          }
          if (mode === "unknown") {
            return {
              kind: "deny",
              reason: "[mmw_route_denied] 无法确定当前会话的工作目录，已拒绝调用。",
            };
          }
        }

        const cwd = cwdOf(exec);
        if (isBootstrapCall(name, cwd, opts.roots)) return next();
        const verdict = shouldAllowWorkspace(cwd, opts.roots, onUnavailable);
        if (!verdict.ok) return { kind: "deny", reason: verdict.reason };
        return next();
      }
    );
    return typeof disposer === "function" ? (disposer as () => void) : () => {};
  } catch (err) {
    opts.logger.warn(
      `mmw-tools: workspace guard not installed: ${err instanceof Error ? err.message : String(err)}`
    );
    return () => {};
  }
}
