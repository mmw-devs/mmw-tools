/**
 * Unified tool descriptors derived from the generated contract catalog.
 *
 * Descriptions, risk, publicName, and requiresConfirmation always come from
 * `contracts/tools.json` via `tools-catalog.generated.ts`. This module only
 * supplies each tool's JSON Schema input contract and standard MCP annotations.
 */
import { resolveOperation, type ContractOperationSpec } from "../../contract/catalog.js";

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolDescriptor {
  /** Canonical `toolId.operationId`. */
  fullId: string;
  /** Short operation id (e.g. `repo_read`, `select_repo`, `mmw_tools_status`). */
  name: string;
  /** Model-facing publicName from `contracts/tools.json`. */
  publicName: string;
  description: string;
  risk: "read" | "write";
  always: boolean;
  requiresConfirmation: boolean;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
}

function specFor(fullId: string): ContractOperationSpec {
  const spec = resolveOperation(fullId);
  if (!spec) {
    throw new Error(`Contract catalog is missing operation ${fullId}`);
  }
  return spec;
}

function buildDescriptor(
  fullId: string,
  name: string,
  inputSchema: Record<string, unknown>,
  annotationOverrides: Partial<ToolAnnotations> = {}
): ToolDescriptor {
  const spec = specFor(fullId);
  const readOnly = spec.risk === "read";
  const destructive = spec.requiresConfirmation || !readOnly;
  return {
    fullId: spec.fullId,
    name,
    publicName: spec.publicName,
    description: spec.description,
    risk: spec.risk,
    always: spec.always,
    requiresConfirmation: spec.requiresConfirmation,
    inputSchema,
    annotations: {
      readOnlyHint: readOnly,
      destructiveHint: destructive,
      idempotentHint: readOnly,
      openWorldHint: false,
      ...annotationOverrides,
    },
  };
}

export const TOOL_DESCRIPTORS: readonly ToolDescriptor[] = [
  buildDescriptor(
    "mmw-tools-status.status",
    "mmw_tools_status",
    {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
    { openWorldHint: false }
  ),
  buildDescriptor(
    "race-ops.select_repo",
    "select_repo",
    {
      type: "object",
      properties: {
        repo: { type: "string", description: "仓库全名，例如 mmw-devs/ffxiv-race-ops" },
      },
      required: ["repo"],
      additionalProperties: false,
    },
    { idempotentHint: true, openWorldHint: true }
  ),
  buildDescriptor(
    "race-ops.mmw_tools_run",
    "mmw_tools_run",
    {
      type: "object",
      properties: {
        user_request: {
          type: "string",
          description: "用户的自然语言诉求。1–8 KiB；不接受含 token 形字符串。",
        },
        branch_name: {
          type: "string",
          description: "可选分支名（默认 content/<date>-<slug>）。",
        },
        draft: {
          type: "boolean",
          description: "建议的 draft PR 标志（仅作为建议，最终由 agent 决定）。",
        },
      },
      required: ["user_request"],
      additionalProperties: false,
    },
    { idempotentHint: true }
  ),
  buildDescriptor("race-ops.repo_status", "repo_status", {
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  }),
  buildDescriptor(
    "race-ops.repo_clone",
    "repo_clone",
    {
      type: "object",
      properties: { force: { type: "boolean" } },
      required: [],
      additionalProperties: false,
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  ),
  buildDescriptor(
    "race-ops.repo_pull",
    "repo_pull",
    {
      type: "object",
      properties: {
        branch: { type: "string" },
        rebase: { type: "boolean" },
      },
      required: [],
      additionalProperties: false,
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  ),
  buildDescriptor("race-ops.repo_read", "repo_read", {
    type: "object",
    properties: {
      path: { type: "string", description: "相对 working_dir 的路径" },
      max_bytes: { type: "number", description: "可选截断" },
    },
    required: ["path"],
    additionalProperties: false,
  }),
  buildDescriptor("race-ops.repo_search", "repo_search", {
    type: "object",
    properties: {
      query: { type: "string", description: "正则表达式" },
      glob: { type: "string", description: "可选路径 glob" },
      max_results: { type: "number" },
    },
    required: ["query"],
    additionalProperties: false,
  }),
  buildDescriptor(
    "race-ops.repo_edit",
    "repo_edit",
    {
      type: "object",
      properties: {
        branch: { type: "string", description: "目标分支名（必须以 content/ 开头）" },
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              mode: { type: "string", enum: ["replace", "insert", "patch"] },
              find: { type: "string" },
              replace: { type: "string" },
              content: { type: "string" },
              patch: { type: "string" },
            },
            required: ["path", "mode"],
            additionalProperties: false,
          },
        },
        commit_message: { type: "string" },
      },
      required: ["branch", "edits", "commit_message"],
      additionalProperties: false,
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  ),
  buildDescriptor(
    "race-ops.pr_create",
    "pr_create",
    {
      type: "object",
      properties: {
        head_branch: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
        draft: { type: "boolean" },
        base: { type: "string" },
      },
      required: ["head_branch", "title", "body"],
      additionalProperties: false,
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  ),
  buildDescriptor(
    "race-ops.pr_close",
    "pr_close",
    {
      type: "object",
      properties: {
        pr_number: { type: "number" },
      },
      required: ["pr_number"],
      additionalProperties: false,
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
  ),
  buildDescriptor(
    "race-ops.pr_list",
    "pr_list",
    {
      type: "object",
      properties: {
        state: { type: "string", enum: ["open", "closed", "all"] },
        base: { type: "string" },
      },
      required: [],
      additionalProperties: false,
    },
    { openWorldHint: true }
  ),
  buildDescriptor(
    "race-ops.pr_preview",
    "pr_preview",
    {
      type: "object",
      properties: {
        pr_number: { type: "number" },
        wait_seconds: { type: "number" },
      },
      required: ["pr_number"],
      additionalProperties: false,
    },
    { openWorldHint: true }
  ),
  buildDescriptor(
    "race-ops.pr_review",
    "pr_review",
    {
      type: "object",
      properties: {
        pr_number: { type: "number" },
        verdict: { type: "string", enum: ["approve", "request_changes"] },
        message: { type: "string" },
      },
      required: ["pr_number", "verdict"],
      additionalProperties: false,
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
  ),
  buildDescriptor(
    "race-ops.pr_merge",
    "pr_merge",
    {
      type: "object",
      properties: {
        pr_number: { type: "number" },
        merge_method: { type: "string", enum: ["merge", "squash", "rebase"] },
        commit_title: { type: "string" },
      },
      required: ["pr_number"],
      additionalProperties: false,
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
  ),
];

export function listToolDescriptors(): ToolDescriptor[] {
  return [...TOOL_DESCRIPTORS];
}
