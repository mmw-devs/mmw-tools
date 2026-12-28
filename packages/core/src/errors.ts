/**
 * Stable error codes aligned with contracts/ERRORS.md.
 *
 * Refusal messages emitted to agents always start with `[<code>] ` so callers
 * can branch on the machine-readable prefix without parsing prose.
 */
export type MmwErrorCode =
  | "mmw_auth_required"
  | "mmw_session_expired"
  | "mmw_route_denied"
  | "mmw_policy_unavailable"
  | "mmw_tool_unavailable"
  | "mmw_contract_mismatch"
  | "mmw_confirmation_required"
  | "mmw_confirmation_denied";

export function formatRefusal(code: string, message: string): string {
  return `[${code}] ${message}`;
}

export class MmwRefusedError extends Error {
  readonly code: MmwErrorCode | string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: MmwErrorCode | string,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(formatRefusal(code, message));
    this.name = "MmwRefusedError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}
