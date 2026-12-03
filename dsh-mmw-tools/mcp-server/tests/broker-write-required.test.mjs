import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, unlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { brokerWriteEnabled } from "../dist/broker-write.js";

test("required broker mode refuses missing or disappearing credentials", () => {
  const previous = process.env.MMW_REQUIRE_BROKER_WRITES;
  const dir = mkdtempSync(path.join(tmpdir(), "mmw-required-broker-"));
  const file = path.join(dir, "identity.json");
  const cfg = { brokerUrl: "http://127.0.0.1:1", writeAuthFile: file };
  const refused = (error) => error?.code === "broker-write-unavailable";
  try {
    delete process.env.MMW_REQUIRE_BROKER_WRITES;
    assert.equal(brokerWriteEnabled(cfg), false, "legacy standalone mode stays available");
    process.env.MMW_REQUIRE_BROKER_WRITES = "1";
    assert.throws(() => brokerWriteEnabled(cfg), refused);
    writeFileSync(file, JSON.stringify({ kind: "feishu", token: "test-identity" }), { mode: 0o600 });
    assert.equal(brokerWriteEnabled(cfg), true);
    assert.throws(() => brokerWriteEnabled({ ...cfg, brokerUrl: "" }), refused);
    unlinkSync(file);
    assert.throws(() => brokerWriteEnabled(cfg), refused, "logout cannot reactivate local git writes");
    writeFileSync(file, "{incomplete", { mode: 0o600 });
    assert.throws(() => brokerWriteEnabled(cfg), refused, "partial credential files fail closed");
  } finally {
    if (previous === undefined) delete process.env.MMW_REQUIRE_BROKER_WRITES;
    else process.env.MMW_REQUIRE_BROKER_WRITES = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
