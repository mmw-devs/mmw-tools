import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

for (const disconnect of ["stdin EOF", "closed stdout"]) {
  test(`MCP child exits cleanly after ${disconnect}`, { timeout: 60_000 }, async (t) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/index.js", import.meta.url))], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const closed = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    if (disconnect === "stdin EOF") {
      child.stdout.resume();
      child.stdin.end();
    } else {
      // Keep stdin open so only the failed initialize response can close
      // the server. This catches unhandled SDK stdout EPIPE events.
      child.stdout.destroy();
      child.stdin.write(JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "disconnect-test", version: "1" } },
      }) + "\n");
    }
    assert.deepEqual(await closed, { code: 0, signal: null }, stderr);
    assert.doesNotMatch(stderr, /EPIPE|Unhandled|shutdown failed/);
  });
}
