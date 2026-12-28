/**
 * MCP form-elicitation ConfirmationPort with optional fallback (ADR-0002).
 *
 * When the connected MCP client advertises `capabilities.elicitation.form`,
 * confirmation is requested inline via `server.elicitInput`. Otherwise, if a
 * fallback port is supplied (e.g. LoopbackWebConfirmPort), it delegates there;
 * without a fallback it fails closed with `status: "required"`.
 */
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  redactTokens,
  type ConfirmationPort,
  type ConfirmationRequest,
  type ConfirmationResult,
} from "@mmw-devs/mmw-tools-core";

export interface McpElicitationConfirmPortOptions {
  getServer: () => Server | undefined;
  fallback?: ConfirmationPort;
  timeoutMs?: number;
}

const DEFAULT_ELICITATION_TIMEOUT_MS = 300_000;

export class McpElicitationConfirmPort implements ConfirmationPort {
  private readonly getServer: () => Server | undefined;
  private readonly fallback: ConfirmationPort | undefined;
  private readonly timeoutMs: number;

  constructor(opts: McpElicitationConfirmPortOptions) {
    this.getServer = opts.getServer;
    this.fallback = opts.fallback;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_ELICITATION_TIMEOUT_MS;
  }

  async confirm(
    request: ConfirmationRequest,
    signal?: AbortSignal
  ): Promise<ConfirmationResult> {
    const server = this.getServer();
    if (!server?.getClientCapabilities()?.elicitation?.form) {
      if (this.fallback) {
        return this.fallback.confirm(request, signal);
      }
      return {
        status: "required",
        reason:
          "当前 MCP 客户端不支持人工确认（elicitation.form），且未启用浏览器确认降级；操作已拒绝。",
      };
    }

    const message =
      `${request.reason}\n` +
      `仓库：${request.repo || "(未指定)"}\n` +
      `工作区：${request.workspaceRoot || "(未指定)"}\n` +
      `操作：${request.operationName}\n` +
      `参数：${redactTokens(JSON.stringify(request.arguments ?? {}))}`;

    const result = await server.elicitInput(
      {
        mode: "form",
        message,
        requestedSchema: {
          type: "object",
          properties: {
            confirm: {
              type: "boolean",
              title: "确认执行这一次操作",
              default: false,
            },
          },
          required: ["confirm"],
        },
      },
      { signal, timeout: this.timeoutMs }
    );

    if (result.action === "accept" && result.content?.confirm === true) {
      return { status: "approved", note: "mcp-elicitation" };
    }
    return { status: "denied", reason: "操作者未批准本次确认" };
  }
}
