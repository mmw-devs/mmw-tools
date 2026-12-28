/**
 * Contract catalog lookup backed solely by `tools-catalog.generated.ts`,
 * which is generated from `contracts/tools.json` by `scripts/check-contracts.mjs`.
 *
 * Never hand-maintain a parallel TOOL_MAP or confirmation list here.
 */
import { TOOL_NAMESPACE, TOOL_OWN_PREFIX } from "../constants.js";
import {
  CATALOG_REVISION,
  CONTRACT_OPERATIONS,
  CONTRACT_VERSION,
  type ContractOperationSpec,
} from "./tools-catalog.generated.js";

export {
  CATALOG_REVISION,
  CONTRACT_OPERATIONS,
  CONTRACT_VERSION,
  type ContractOperationSpec,
};

const BY_PUBLIC_NAME = new Map<string, ContractOperationSpec>();
const BY_FULL_ID = new Map<string, ContractOperationSpec>();
const BY_OPERATION_ID = new Map<string, ContractOperationSpec>();

for (const op of CONTRACT_OPERATIONS) {
  BY_PUBLIC_NAME.set(op.publicName, op);
  BY_FULL_ID.set(op.fullId, op);
  if (!BY_OPERATION_ID.has(op.id)) {
    BY_OPERATION_ID.set(op.id, op);
  }
}

/**
 * Resolve any supported identifier (publicName, `toolId.operationId`, or
 * canonical operation id) to the single contract specification.
 */
export function resolveOperation(nameOrId: string): ContractOperationSpec | undefined {
  if (typeof nameOrId !== "string" || nameOrId.length === 0) return undefined;
  return (
    BY_PUBLIC_NAME.get(nameOrId) ??
    BY_FULL_ID.get(nameOrId) ??
    BY_OPERATION_ID.get(nameOrId)
  );
}

/**
 * True when `name` belongs to the MMW Tools namespace or matches a known
 * contract operation id/fullId.
 */
export function isMmwToolName(name: string): boolean {
  if (typeof name !== "string" || name.length === 0) return false;
  return (
    name.startsWith(TOOL_NAMESPACE) ||
    name.startsWith(TOOL_OWN_PREFIX) ||
    BY_PUBLIC_NAME.has(name) ||
    BY_FULL_ID.has(name) ||
    BY_OPERATION_ID.has(name)
  );
}
