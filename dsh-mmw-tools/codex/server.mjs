#!/usr/bin/env node
import path from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { mkdir, realpath, stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createCompatHost } from "./host.mjs";
import { createLocalWeb } from "./web.mjs";
import { loadConfig } from "./config.mjs";

const { values } = parseArgs({ options: {
  workspace: { type: "string" }, config: { type: "string" }, "data-dir": { type: "string" },
  help: { type: "boolean", short: "h" },
}, allowPositionals: false, strict: true });
if (values.help) {
  process.stdout.write("Usage: node codex/server.mjs --workspace /absolute/managed/checkout [--config /absolute/config.json] [--data-dir /absolute/private/state]\n");
  process.exit(0);
}
if (!values.workspace || !path.isAbsolute(values.workspace)) {
  throw new Error("--workspace must explicitly name an absolute directory");
}
const workspace = await realpath(values.workspace);
if (!(await stat(workspace)).isDirectory()) throw new Error("--workspace must be a directory");
for (const key of ["config", "data-dir"]) {
  if (values[key] && !path.isAbsolute(values[key])) throw new Error(`--${key} must be absolute`);
}
const workspaceKey = createHash("sha256").update(workspace).digest("hex").slice(0, 16);
const dataDir = values["data-dir"] ?? process.env.MMW_TOOLS_DATA_DIR ?? path.join(homedir(), ".codex", "mmw-tools", workspaceKey);
if (!path.isAbsolute(dataDir)) throw new Error("MMW_TOOLS_DATA_DIR must be absolute");
await mkdir(dataDir, { recursive: true, mode: 0o700 });
process.env.MMW_TOOLS_DATA_DIR = dataDir;
process.env.DSH_MMW_TOOLS_FEISHU_TOKEN = path.join(dataDir, "dsh-mmw-tools-feishu.json");
process.env.DSH_MMW_TOOLS_REPOS_CACHE = path.join(dataDir, "mmw-tools-repos.json");
process.env.DSH_GITHUB_ENGINEER_SESSION = path.join(dataDir, "dsh-mmw-tools-session.json");
process.env.DSH_GITHUB_ENGINEER_AUDIT = path.join(dataDir, "dsh-mmw-tools-audit.jsonl");
process.env.MMW_REQUIRE_BROKER_WRITES = "1";
delete process.env.GHOST_TOKEN;

// Initialize state overrides before importing modules with default paths.
const { apply } = await import("../lib/index.js");
const { redactTokens } = await import("../lib/util/redaction.js");
const logger = Object.fromEntries(["info", "warn", "error"].map((level) => [level,
  (message) => process.stderr.write(`[mmw-tools ${level}] ${redactTokens(String(message))}\n`)]));
const config = await loadConfig({ workspace, configFile: values.config });
const web = await createLocalWeb({ workspace, logger });
let host;
let connected = false;
let closing = false;
let closePromise;
let server;
host = createCompatHost({
  workspace, webServer: web.service, logger,
  onToolsChanged: async () => {
    if (connected && !closing) await server.sendToolListChanged();
  },
  confirm: async ({ name, args, reason, signal }) => {
    if (!server.getClientCapabilities()?.elicitation?.form) {
      throw new Error("[mmw_confirmation_required] 当前 MCP 客户端不支持人工确认；操作已拒绝");
    }
    const result = await server.elicitInput({
      mode: "form",
      message: `${reason}\n工作区：${workspace}\n操作：${name}\n参数：${redactTokens(JSON.stringify(args))}`,
      requestedSchema: {
        type: "object", properties: { confirm: { type: "boolean", title: "确认执行这一次操作", default: false } },
        required: ["confirm"],
      },
    }, { signal, timeout: 300_000 });
    return result.action === "accept" && result.content?.confirm === true;
  },
});

async function shutdown() {
  if (closePromise) return closePromise;
  closing = true;
  connected = false;
  closePromise = (async () => {
    await host.dispose();
    await web.close();
    await server?.close();
  })();
  return closePromise;
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => { void shutdown().catch((error) => { logger.error(error.message); process.exitCode = 1; }); });
}
process.stdin.once("end", () => { void shutdown().catch((error) => { logger.error(error.message); process.exitCode = 1; }); });
process.stdout.on("error", (error) => {
  if (error.code !== "EPIPE") { logger.error(error.message); process.exitCode = 1; }
  void shutdown().catch((failure) => { logger.error(failure.message); process.exitCode = 1; });
});

try {
  apply(host.ctx, config);
  const required = ["select_repo", "repo_read", "repo_edit", "pr_create", "pr_merge", "pr_close", "mmw_tools_status", "mmw_tools_run"];
  // Both host and child load dependencies; Windows-mounted checkouts can
  // need substantially longer on a cold filesystem cache.
  const deadline = Date.now() + 60_000;
  while (!required.every((name) => host.listTools().some((tool) => tool.name === name))) {
    if (closing) throw new Error("MCP startup cancelled");
    if (Date.now() >= deadline) throw new Error("Original mmw-tools MCP child did not finish registering tools; see stderr");
    await delay(25);
  }
  const instructions = host.getInstructions()
    .replaceAll("Settings → MMW Tools 授权", "本地授权页")
    .replaceAll("Settings → MMW Tools", "本地授权页");
  server = new Server({ name: "mmw-tools-codex", version: "0.1.0" }, {
    capabilities: { tools: { listChanged: true } },
    instructions: `${instructions}\n\n本地授权页：${web.url}。登录由用户在浏览器完成。`,
  });
  server.onclose = () => { void shutdown().catch((error) => logger.error(error.message)); };
  server.onerror = (error) => logger.error(error.message ?? error);
  server.oninitialized = () => { connected = true; };
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: host.listTools() }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    try {
      const result = await host.callTool(request.params.name, request.params.arguments, { signal: extra.signal });
      if (request.params.name === "mmw_tools_status") {
        return { ...result, content: [...result.content, { type: "text", text: `本地授权页：${web.url}` }] };
      }
      return result;
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: redactTokens(String(error.message ?? error)) }] };
    }
  });
  await server.connect(new StdioServerTransport());
  logger.info(`Ready for ${workspace}; local authorization page: ${web.url}`);
} catch (error) {
  logger.error(error.message ?? error);
  await shutdown();
  process.exitCode = 1;
}
