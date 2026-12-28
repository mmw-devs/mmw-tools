import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  CONTRACT_OPERATIONS,
  isMmwToolName,
  listToolDescriptors,
  resolveOperation,
} from "../dist/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const toolsJson = JSON.parse(readFileSync(path.join(ROOT, "contracts", "tools.json"), "utf8"));

test("CONTRACT_OPERATIONS matches contracts/tools.json", () => {
  const expected = [];
  for (const tool of toolsJson.tools) {
    for (const op of tool.operations) {
      expected.push({
        fullId: `${tool.id}.${op.id}`,
        publicName: op.publicName,
        risk: op.risk,
        requiresConfirmation: op.requiresConfirmation === true,
      });
    }
  }
  assert.equal(CONTRACT_OPERATIONS.length, expected.length);
  for (let i = 0; i < expected.length; i++) {
    assert.equal(CONTRACT_OPERATIONS[i].fullId, expected[i].fullId);
    assert.equal(CONTRACT_OPERATIONS[i].publicName, expected[i].publicName);
    assert.equal(CONTRACT_OPERATIONS[i].risk, expected[i].risk);
    assert.equal(CONTRACT_OPERATIONS[i].requiresConfirmation, expected[i].requiresConfirmation);
  }
});

test("only pr_close, pr_review, and pr_merge require confirmation", () => {
  const confirming = CONTRACT_OPERATIONS.filter((op) => op.requiresConfirmation).map((op) => op.id);
  assert.deepEqual(confirming.sort(), ["pr_close", "pr_merge", "pr_review"]);
});

test("resolveOperation resolves publicName, fullId, and canonical id identically", () => {
  const byPublic = resolveOperation("mcp__mmw-tools__pr_merge");
  const byFull = resolveOperation("race-ops.pr_merge");
  const byId = resolveOperation("pr_merge");
  assert.ok(byPublic);
  assert.deepEqual(byPublic, byFull);
  assert.deepEqual(byPublic, byId);
  assert.equal(byPublic.requiresConfirmation, true);

  assert.equal(resolveOperation("mmw_tools_status")?.always, true);
  assert.equal(resolveOperation("mmw-tools-status.status")?.always, true);
  assert.equal(resolveOperation("status")?.always, true);
  assert.equal(resolveOperation("read"), undefined);
  assert.equal(isMmwToolName("read"), false);
  assert.equal(isMmwToolName("mcp__mmw-tools__unknown"), true);
});

test("listToolDescriptors covers every contract operation with accurate annotations", () => {
  const descriptors = listToolDescriptors();
  assert.equal(descriptors.length, CONTRACT_OPERATIONS.length);
  const byFullId = new Map(descriptors.map((d) => [d.fullId, d]));
  for (const op of CONTRACT_OPERATIONS) {
    const desc = byFullId.get(op.fullId);
    assert.ok(desc, `missing descriptor for ${op.fullId}`);
    assert.equal(desc.publicName, op.publicName);
    assert.equal(desc.requiresConfirmation, op.requiresConfirmation);
    if (op.risk === "write") {
      assert.equal(desc.annotations.readOnlyHint, false, `${op.fullId} must not be readOnlyHint`);
    }
    if (op.requiresConfirmation) {
      assert.equal(desc.annotations.destructiveHint, true, `${op.fullId} must be destructiveHint`);
    }
  }
});
