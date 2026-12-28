import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { GithubRefusedError, brokerWriteEnabled, prClose, prMerge, prReview } from "../dist/index.js";

test("brokerWriteEnabled refuses when requireBrokerWrites is true and credentials are missing", () => {
  assert.throws(
    () =>
      brokerWriteEnabled({
        brokerUrl: "",
        writeAuthFile: "",
        requireBrokerWrites: true,
      }),
    (err) => err instanceof GithubRefusedError && err.code === "broker-write-unavailable"
  );
});

test("brokerWriteEnabled refuses when MMW_REQUIRE_BROKER_WRITES=1 and credentials are missing", () => {
  const prev = process.env.MMW_REQUIRE_BROKER_WRITES;
  process.env.MMW_REQUIRE_BROKER_WRITES = "1";
  try {
    assert.throws(
      () => brokerWriteEnabled({ brokerUrl: "https://broker.example.test", writeAuthFile: "" }),
      (err) => err instanceof GithubRefusedError && err.code === "broker-write-unavailable"
    );
  } finally {
    if (prev === undefined) delete process.env.MMW_REQUIRE_BROKER_WRITES;
    else process.env.MMW_REQUIRE_BROKER_WRITES = prev;
  }
});

test("mutating PR tools refuse before any local fallback when broker writes are required", async () => {
  const baseCfg = {
    workingDir: tmpdir(),
    repoOwner: "mmw-devs",
    repoName: "ffxiv-race-ops",
    branchPrefix: "content/",
    brokerUrl: "",
    writeAuthFile: "",
    requireBrokerWrites: true,
  };
  await assert.rejects(
    () => prClose({ pr_number: 1 }, baseCfg),
    (err) => err instanceof GithubRefusedError && err.code === "broker-write-unavailable"
  );
  await assert.rejects(
    () => prMerge({ pr_number: 1 }, baseCfg),
    (err) => err instanceof GithubRefusedError && err.code === "broker-write-unavailable"
  );
  await assert.rejects(
    () => prReview({ pr_number: 1, verdict: "approve" }, baseCfg),
    (err) => err instanceof GithubRefusedError && err.code === "broker-write-unavailable"
  );
});

test("brokerWriteEnabled returns true when broker URL and credential exist", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mmw-core-write-"));
  try {
    const authFile = path.join(dir, "write-auth.json");
    writeFileSync(authFile, JSON.stringify({ kind: "feishu", token: "tok_test_123456" }), "utf8");
    assert.equal(
      brokerWriteEnabled({
        brokerUrl: "https://broker.example.test",
        writeAuthFile: authFile,
        requireBrokerWrites: true,
      }),
      true
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
