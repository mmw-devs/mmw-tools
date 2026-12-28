#!/usr/bin/env node
/**
 * Registers the single-process `mmw-tools` MCP server with Codex.
 *
 * Zero third-party dependencies. Supports both self-contained GitHub Release
 * bundles (`./runtime/cli.js`) and local repository checkouts
 * (`../../packages/mcp-runtime/dist/cli.js`).
 */
import { constants, realpathSync } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const ENTRY = fileURLToPath(import.meta.url);
const ADAPTER_DIR = path.dirname(ENTRY);
const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CONFIRM_MODES = new Set(["auto", "elicitation-only", "web", "server"]);

const HELP = `mmw-tools Codex 安装器

用法:
  node install.mjs --workspace <目标仓库绝对路径> [选项]

选项:
  --workspace <dir>         必填。要绑定的目标仓库工作区绝对路径
  --name <name>             MCP 服务名称（默认: mmw-tools）
  --data-dir <dir>          可选。独立状态目录（必须为绝对路径）
  --confirm-mode <mode>     确认模式: auto | elicitation-only | web | server（默认: auto）
  --auth-url <url>          可选。覆盖 auth core 地址
  --broker-url <url>        可选。覆盖 broker 地址
  --codex <path>            可选。显式指定 codex 可执行文件或 npm .cmd shim
  --no-browser              禁止运行时自动拉起浏览器
  --dry-run                 只打印安装计划 JSON，不修改 Codex 配置
  --help, -h                显示帮助
`;

async function existingFile(target, label) {
  const resolved = await realpath(target).catch(() => {
    throw new Error(`${label} not found: ${target}`);
  });
  const info = await stat(resolved);
  if (!info.isFile()) {
    throw new Error(`${label} is not a file: ${resolved}`);
  }
  await access(resolved, constants.R_OK);
  return resolved;
}

async function existingDirectory(target, label) {
  const resolved = await realpath(target).catch(() => {
    throw new Error(`${label} not found: ${target}`);
  });
  const info = await stat(resolved);
  if (!info.isDirectory()) {
    throw new Error(`${label} is not a directory: ${resolved}`);
  }
  return resolved;
}

export function parseInstallArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      workspace: { type: "string" },
      name: { type: "string" },
      "data-dir": { type: "string" },
      "confirm-mode": { type: "string" },
      "auth-url": { type: "string" },
      "broker-url": { type: "string" },
      codex: { type: "string" },
      "no-browser": { type: "boolean" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });

  if (values.help) {
    return { help: true };
  }

  const name = values.name ?? "mmw-tools";
  if (!NAME_RE.test(name)) {
    throw new Error(`invalid --name "${name}" (expected 1-64 chars of A-Z, a-z, 0-9, _, -)`);
  }

  const workspace = values.workspace;
  if (!workspace || !path.isAbsolute(workspace)) {
    throw new Error("--workspace is required and must be an absolute path");
  }

  const dataDir = values["data-dir"];
  if (dataDir !== undefined && !path.isAbsolute(dataDir)) {
    throw new Error("--data-dir must be an absolute path");
  }

  const confirmMode = values["confirm-mode"] ?? "auto";
  if (!CONFIRM_MODES.has(confirmMode)) {
    throw new Error(`invalid --confirm-mode "${confirmMode}" (expected auto | elicitation-only | web | server)`);
  }

  return {
    help: false,
    name,
    workspace,
    dataDir,
    confirmMode,
    authUrl: values["auth-url"],
    brokerUrl: values["broker-url"],
    codex: values.codex,
    noBrowser: Boolean(values["no-browser"]),
    dryRun: Boolean(values["dry-run"]),
  };
}

export async function resolveRuntimeCli(baseDir = ADAPTER_DIR) {
  const candidates = [
    path.join(baseDir, "runtime", "cli.js"),
    path.resolve(baseDir, "..", "..", "packages", "mcp-runtime", "dist", "cli.js"),
  ];
  for (const candidate of candidates) {
    try {
      return await existingFile(candidate, "runtime cli");
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    `Could not locate mmw-tools runtime cli.js. Checked:\n${candidates.map((c) => `  - ${c}`).join("\n")}\nRun \`node dsh-mmw-tools/node_modules/typescript/bin/tsc -p packages/core/tsconfig.json\` and build packages/mcp-runtime, or use a release bundle.`
  );
}

/**
 * Parses a Windows npm `.cmd` shim without executing it through a shell.
 * Returns the resolved JS entry path if the shim matches the standard npm pattern.
 */
export async function parseWindowsCmdShim(shimPath, readFileImpl = readFile, checkFile = existingFile) {
  const shimDir = path.dirname(shimPath);
  const content = await readFileImpl(shimPath, "utf8");
  const match = content.match(/"%(?:~dp0|dp0%)\\([^"]+?\.m?js)"/i);
  if (!match) {
    return null;
  }
  const relEntry = match[1].replace(/\\/g, path.sep);
  const candidate = path.resolve(shimDir, relEntry);
  return checkFile(candidate, "Codex npm entry").catch(() => null);
}

function findOnPath(binaryName, platform = process.platform) {
  const finder = platform === "win32" ? "where.exe" : "which";
  const result = spawnSync(finder, [binaryName], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  if (result.status !== 0 || !result.stdout) return null;
  const lines = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  if (platform === "win32") {
    const exe = lines.find((line) => /\.(exe)$/i.test(line));
    if (exe) return exe;
    const cmd = lines.find((line) => /\.(cmd|bat)$/i.test(line));
    if (cmd) return cmd;
  }
  return lines[0];
}

export async function resolveCodexLauncher(explicitPath, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const execPath = opts.execPath ?? process.execPath;
  const locate = opts.findOnPath ?? ((bin) => findOnPath(bin, platform));
  const target = explicitPath ?? locate("codex");
  if (!target) {
    throw new Error("Could not find `codex` on PATH; pass --codex <absolute path to codex>");
  }
  const resolved = await existingFile(target, "Codex executable");
  if (platform === "win32" && /\.(cmd|bat)$/i.test(resolved)) {
    const jsEntry = await parseWindowsCmdShim(resolved, opts.readFile, opts.existingFile);
    if (!jsEntry) {
      throw new Error(
        "This Windows batch launcher is not a supported Codex npm shim; provide --codex pointing to codex.exe"
      );
    }
    return { command: execPath, prefix: [jsEntry] };
  }
  return { command: resolved, prefix: [] };
}

export async function buildInstallPlan(options, deps = {}) {
  const resolvedWorkspace = await existingDirectory(options.workspace, "workspace");
  const runtime = await existingFile(deps.execPath ?? process.execPath, "Node runtime");
  const cliPath = await (deps.resolveRuntimeCli ?? resolveRuntimeCli)(deps.baseDir ?? ADAPTER_DIR);
  const serverArgs = [cliPath, "serve", "--adapter", "codex", "--workspace", resolvedWorkspace];

  if (options.dataDir) {
    serverArgs.push("--data-dir", path.resolve(options.dataDir));
  }
  if (options.confirmMode && options.confirmMode !== "auto") {
    serverArgs.push("--confirm-mode", options.confirmMode);
  }
  if (options.authUrl) {
    serverArgs.push("--auth-url", options.authUrl);
  }
  if (options.brokerUrl) {
    serverArgs.push("--broker-url", options.brokerUrl);
  }
  if (options.noBrowser) {
    serverArgs.push("--no-browser");
  }

  const launcher = await (deps.resolveCodexLauncher ?? resolveCodexLauncher)(options.codex);

  return {
    name: options.name,
    adapter: "codex",
    workspace: resolvedWorkspace,
    confirmMode: options.confirmMode ?? "auto",
    server: {
      command: runtime,
      args: serverArgs,
    },
    registration: {
      command: launcher.command,
      args: [...launcher.prefix, "mcp", "add", options.name, "--", runtime, ...serverArgs],
    },
  };
}

export async function install(argv = process.argv.slice(2), deps = {}) {
  const options = parseInstallArgs(argv);
  const out = deps.stdout ?? ((text) => process.stdout.write(text));
  if (options.help) {
    out(HELP);
    return null;
  }
  const plan = await buildInstallPlan(options, deps);
  if (options.dryRun) {
    out(`${JSON.stringify(plan, null, 2)}\n`);
    return plan;
  }
  const spawn = deps.spawnSync ?? spawnSync;
  const result = spawn(plan.registration.command, plan.registration.args, {
    shell: false,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) {
    throw new Error(`Could not start Codex: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`Codex registration failed (${result.signal ?? result.status})`);
  }
  out(
    `MMW Tools registered as "${options.name}" for workspace ${plan.workspace}.\n` +
      `Start a new Codex session to load it, and sign in with \`node "${plan.server.args[0]}" login\` or via \`mmw_tools_status\`.\n`
  );
  return plan;
}

function isMainModule() {
  if (typeof process.argv[1] !== "string") return false;
  const resolved = path.resolve(process.argv[1]);
  if (import.meta.url === pathToFileURL(resolved).href) return true;
  try {
    return import.meta.url === pathToFileURL(realpathSync(resolved)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  install().catch((err) => {
    process.stderr.write(`mmw-tools codex install error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
