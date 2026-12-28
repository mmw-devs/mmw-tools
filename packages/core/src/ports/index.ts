/**
 * Platform adapter ports (SPI) defined by packages/core.
 *
 * Core enforces policy, workspace checks, confirmation sequencing, post-confirm
 * rechecks, and audit logging. Platform adapters only implement these ports.
 */

export interface WorkspacePort {
  /** Return the calling session's current working directory, or undefined. */
  getWorkingDirectory(sessionId: string): string | undefined;
}

export interface ConfirmationRequest {
  runId: string;
  sessionId: string;
  /** Canonical `toolId.operationId`. */
  operationId: string;
  /** Short operation name (e.g. `pr_merge`). */
  operationName: string;
  repo: string;
  workspaceRoot: string;
  reason: string;
  /** Arguments snapshot (safe to display after redaction). */
  arguments: Record<string, unknown>;
}

export type ConfirmationResult =
  | { status: "approved"; note?: string; confirmationId?: string }
  | { status: "denied"; reason?: string }
  | { status: "required"; reason: string; url?: string; ticketId?: string };

export interface ConfirmationPort {
  confirm(
    request: ConfirmationRequest,
    signal?: AbortSignal
  ): Promise<ConfirmationResult>;
}

export interface AuthSignInHint {
  mode: "panel" | "cli-and-web" | "cli";
  message: string;
  loginUrl?: string;
  cliCommand?: string;
}

export interface AuthUiPort {
  describeSignIn(): AuthSignInHint;
}

export interface LoggerPort {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}
