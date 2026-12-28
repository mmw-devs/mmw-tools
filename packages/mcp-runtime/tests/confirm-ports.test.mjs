import assert from "node:assert/strict";
import { test } from "node:test";

import {
  LoopbackWebConfirmPort,
  LoopbackWebService,
  McpElicitationConfirmPort,
} from "../dist/index.js";

function makeFakeFeishu() {
  return {
    authServiceUrl: "https://auth.example.test",
    async view() {
      return {
        signedIn: false,
        authServiceUrl: "https://auth.example.test",
        roles: [],
        expiresAt: 0,
        secondsRemaining: 0,
        tokenMasked: "",
      };
    },
    async begin() {
      throw new Error("unused");
    },
    async poll() {
      throw new Error("unused");
    },
    async logout() {},
  };
}

function makeRequest(prNumber = 12) {
  return {
    runId: "run_test",
    sessionId: "s1",
    operationId: "race-ops.pr_merge",
    operationName: "pr_merge",
    repo: "mmw-devs/ffxiv-race-ops",
    workspaceRoot: "/tmp/ws",
    reason: "确认合并 PR",
    arguments: { pr_number: prNumber },
  };
}

async function decideViaHttp(web, ticketId, decision) {
  const res = await fetch(`${web.origin}/api/confirm/${ticketId}/decide`, {
    method: "POST",
    headers: {
      origin: web.origin,
      "x-mmw-csrf": web.csrfToken,
      "content-type": "application/json",
    },
    body: JSON.stringify({ decision }),
  });
  assert.equal(res.status, 200);
}

test("LoopbackWebConfirmPort approves synchronously and consumes the ticket", async () => {
  const web = await LoopbackWebService.start({ feishu: makeFakeFeishu() });
  try {
    let openedUrl = null;
    const port = new LoopbackWebConfirmPort({
      web,
      syncWaitMs: 2_000,
      autoOpenBrowser: true,
      opener: async (url) => {
        openedUrl = url;
        const ticketId = url.split("/").pop();
        setTimeout(() => void decideViaHttp(web, ticketId, "approve"), 30);
        return true;
      },
    });
    const res = await port.confirm(makeRequest(12));
    assert.deepEqual(res, { status: "approved", note: "browser-sync" });
    assert.ok(openedUrl);

    // Ticket is consumed: a second call must not reuse it.
    const portNoWait = new LoopbackWebConfirmPort({
      web,
      syncWaitMs: 0,
      autoOpenBrowser: false,
    });
    const second = await portNoWait.confirm(makeRequest(12));
    assert.equal(second.status, "required");
  } finally {
    await web.close();
  }
});

test("LoopbackWebConfirmPort handles sync deny", async () => {
  const web = await LoopbackWebService.start({ feishu: makeFakeFeishu() });
  try {
    const port = new LoopbackWebConfirmPort({
      web,
      syncWaitMs: 2_000,
      autoOpenBrowser: true,
      opener: async (url) => {
        const ticketId = url.split("/").pop();
        setTimeout(() => void decideViaHttp(web, ticketId, "deny"), 20);
        return true;
      },
    });
    const res = await port.confirm(makeRequest(12));
    assert.equal(res.status, "denied");
  } finally {
    await web.close();
  }
});

test("LoopbackWebConfirmPort hybrid flow: timeout returns URL, approval lets matching retry pass only", async () => {
  const web = await LoopbackWebService.start({ feishu: makeFakeFeishu() });
  try {
    const port = new LoopbackWebConfirmPort({
      web,
      syncWaitMs: 40,
      autoOpenBrowser: false,
    });
    const first = await port.confirm(makeRequest(12));
    assert.equal(first.status, "required");
    assert.ok(first.url);
    assert.ok(first.ticketId);

    // Operator approves in browser after the short wait expired.
    await decideViaHttp(web, first.ticketId, "approve");

    // Different PR number MUST NOT match the approved ticket.
    const tampered = await port.confirm(makeRequest(13));
    assert.equal(tampered.status, "required");
    assert.notEqual(tampered.ticketId, first.ticketId);

    // Exact matching retry consumes the approved ticket.
    const retried = await port.confirm(makeRequest(12));
    assert.deepEqual(retried, { status: "approved", note: "browser-ticket" });

    // A third call cannot replay the consumed ticket.
    const replay = await port.confirm(makeRequest(12));
    assert.equal(replay.status, "required");
  } finally {
    await web.close();
  }
});

test("McpElicitationConfirmPort uses elicitation when supported and honors fallback policy otherwise", async () => {
  const req = makeRequest(9);

  // 1. Supported & accepted
  const acceptedPort = new McpElicitationConfirmPort({
    getServer: () => ({
      getClientCapabilities: () => ({ elicitation: { form: {} } }),
      elicitInput: async () => ({ action: "accept", content: { confirm: true } }),
    }),
  });
  assert.deepEqual(await acceptedPort.confirm(req), {
    status: "approved",
    note: "mcp-elicitation",
  });

  // 2. Supported & declined
  const declinedPort = new McpElicitationConfirmPort({
    getServer: () => ({
      getClientCapabilities: () => ({ elicitation: { form: {} } }),
      elicitInput: async () => ({ action: "decline" }),
    }),
  });
  assert.equal((await declinedPort.confirm(req)).status, "denied");

  // 3. Unsupported without fallback (strict elicitation-only)
  const strictPort = new McpElicitationConfirmPort({
    getServer: () => ({ getClientCapabilities: () => ({}) }),
  });
  assert.equal((await strictPort.confirm(req)).status, "required");

  // 4. Unsupported with fallback (Codex auto mode)
  let fallbackCalled = 0;
  const fallbackPort = new McpElicitationConfirmPort({
    getServer: () => ({ getClientCapabilities: () => ({}) }),
    fallback: {
      async confirm() {
        fallbackCalled += 1;
        return { status: "approved", note: "fallback-web" };
      },
    },
  });
  assert.deepEqual(await fallbackPort.confirm(req), {
    status: "approved",
    note: "fallback-web",
  });
  assert.equal(fallbackCalled, 1);
});
