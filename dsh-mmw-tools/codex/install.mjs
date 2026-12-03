#!/usr/bin/env node
import { access, realpath, stat, readFile, writeFile, rename, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { loadConfig } from "./config.mjs";

const ENTRY = fileURLToPath(import.meta.url);
const SERVER = fileURLToPath(new URL("./server.mjs", import.meta.url));
const HELP = `Install the local MMW Tools MCP adapter in Codex.

Usage:
  node codex/install.mjs --workspace /absolute/path [--dry-run]

Options:
  --workspace DIR  Explicit managed repository workspace (required).
  --config FILE    Absolute data-only YAML/JSON configuration file.
  --data-dir DIR   Absolute credential/cache/audit directory for this adapter.
  --name NAME      Codex MCP server name (default: mmw-tools).
  --codex FILE     Codex executable or npm launcher (default: codex on PATH).
  --dry-run        Print the exact registration plan without changing Codex.
  --help           Show this help.

The installer registers only the named MCP server through codex mcp add and
sets its startup_timeout_sec to 120, retaining other Codex configuration.
Use a different --name for a different fixed workspace. Start a new Codex chat
after registration, call mmw_tools_status and open its local Feishu login page.
`;

export function parseInstallArgs(argv) {
  const result = { name: "mmw-tools", dryRun: false };
  const keys = new Map([
    ["--workspace", "workspace"], ["--config", "configFile"],
    ["--data-dir", "dataDir"], ["--name", "name"], ["--codex", "codex"],
  ]);
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") { result.help = true;continue; }
    if (arg === "--dry-run") { result.dryRun = true;continue; }
    const key = keys.get(arg);
    if (!key || seen.has(key) || !argv[i + 1] || argv[i + 1].startsWith("--")) {
      throw new Error(`invalid or repeated argument: ${arg}`);
    }
    seen.add(key);result[key] = argv[++i];
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(result.name)) throw new Error("--name must use letters, digits, underscores, or hyphens");
  return result;
}

async function existingFile(file, label) {
  const resolved = await realpath(file);
  if (!(await stat(resolved)).isFile()) throw new Error(`${label} must be a file`);
  return resolved;
}

/** Resolve npm's Windows launcher to its JS entry so no command shell is needed. */
export async function resolveCodexLauncher(value = "codex", { platform = process.platform, env = process.env } = {}) {
  const hasSeparator = value.includes("/") || value.includes("\\");
  const extensions = platform === "win32"
    ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];
  const suffixes = path.extname(value) ? [""] : ["", ...extensions];
  const candidates = hasSeparator || path.isAbsolute(value)
    ? [path.resolve(value)]
    : (env.PATH ?? "").split(platform === "win32" ? ";" : path.delimiter)
      .filter(Boolean).flatMap((dir) => suffixes.map((suffix) => path.join(dir, `${value}${suffix}`)));
  let executable;
  for (const candidate of candidates) {
    try {
      await access(candidate, platform === "win32" ? constants.F_OK : constants.X_OK);
      if ((await stat(candidate)).isFile()) { executable = await realpath(candidate);break; }
    } catch { /* try the next PATH candidate */ }
  }
  if (!executable) throw new Error("Codex executable was not found; provide --codex /absolute/path");
  if (platform === "win32" && /\.(cmd|bat)$/i.test(executable)) {
    const npmEntry = path.join(path.dirname(executable), "node_modules", "@openai", "codex", "bin", "codex.js");
    try {
      return { command: process.execPath, prefix: [await existingFile(npmEntry, "Codex npm entry")] };
    } catch {
      throw new Error("This Windows batch launcher is not a supported Codex npm shim; provide --codex pointing to codex.exe");
    }
  }
  return { command: executable, prefix: [] };
}

/** Preserve the generated TOML and every setting except this server's timeout. */
export async function updateStartupTimeout(file, name, seconds = 60) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name) || !Number.isInteger(seconds) || seconds < 1) {
    throw new Error("invalid MCP startup policy");
  }
  const target = await realpath(file);
  const original = await readFile(target, "utf8");
  const expected = parseToml(original);
  const config = expected.mcp_servers?.[name];
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(`Codex did not write the ${name} MCP server configuration`);
  }
  config.startup_timeout_sec = seconds;
  delete config.startup_timeout_ms;
  const newline = original.includes("\r\n") ? "\r\n" : "\n";
  const lines = original.split(/\r?\n/);
  const header = new RegExp(`^\\s*\\[\\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\\s*\\.\\s*(?:${name}|"${name}"|'${name}')\\s*\\]\\s*(?:#.*)?$`);
  const starts = lines.flatMap((line, index) => header.test(line) ? [index] : []);
  if (starts.length !== 1) throw new Error("Cannot safely locate the generated MCP table; configure its startup timeout manually");
  const start = starts[0];
  let end = start + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
  const timeoutKey = /^\s*(?:startup_timeout_(?:sec|ms)|"startup_timeout_(?:sec|ms)"|'startup_timeout_(?:sec|ms)')\s*=/;
  const body = lines.slice(start + 1, end).filter((line) => !timeoutKey.test(line));
  const updated = [...lines.slice(0, start + 1), `startup_timeout_sec = ${seconds}`, ...body, ...lines.slice(end)].join(newline);
  if (!isDeepStrictEqual(parseToml(updated), expected)) {
    throw new Error("Refusing a timeout update that would change other Codex settings");
  }
  const mode = (await stat(target)).mode & 0o777;
  const temporary = path.join(path.dirname(target), `.mmw-startup-${process.pid}-${randomUUID()}.toml`);
  try {
    await writeFile(temporary, updated, { flag: "wx", mode });
    if (await readFile(target, "utf8") !== original) throw new Error("Codex configuration changed concurrently; rerun installation");
    await rename(temporary, target);
  } finally {
    await unlink(temporary).catch((error) => { if (error.code !== "ENOENT") throw error; });
  }
}

export async function buildInstallPlan(options) {
  const config = await loadConfig({ workspace: options.workspace, configFile: options.configFile });
  const runtime = await existingFile(process.execPath, "Node runtime");
  const server = await existingFile(SERVER, "MCP server entry");
  const serverArgs = [server, "--workspace", config.workingDir];
  if (options.configFile) serverArgs.push("--config", await existingFile(options.configFile, "config"));
  if (options.dataDir) {
    if (!path.isAbsolute(options.dataDir)) throw new Error("--data-dir must be an absolute path");
    serverArgs.push("--data-dir", path.resolve(options.dataDir));
  }
  const launcher = await resolveCodexLauncher(options.codex);
  const codexHome = process.env.CODEX_HOME ?? path.join(homedir(), ".codex");
  if (!path.isAbsolute(codexHome)) throw new Error("CODEX_HOME must be absolute");
  return {
    name: options.name,
    workspace: config.workingDir,
    server: { command: runtime, args: serverArgs },
    registration: {
      command: launcher.command,
      args: [...launcher.prefix, "mcp", "add", options.name, "--", runtime, ...serverArgs],
    },
    startupPolicy: { file: path.join(codexHome, "config.toml"), name: options.name, startup_timeout_sec: 120 },
  };
}

export async function install(argv = process.argv.slice(2)) {
  const options = parseInstallArgs(argv);
  if (options.help) { process.stdout.write(HELP);return; }
  const plan = await buildInstallPlan(options);
  if (options.dryRun) { process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);return plan; }
  const result = spawnSync(plan.registration.command, plan.registration.args, {
    shell: false, stdio: "inherit", windowsHide: true,
  });
  if (result.error) throw new Error(`Could not start Codex: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`Codex registration failed (${result.signal ?? result.status})`);
  await updateStartupTimeout(plan.startupPolicy.file, plan.name, plan.startupPolicy.startup_timeout_sec);
  process.stdout.write(`MMW Tools registered as ${options.name}. Start a new Codex chat to use it.\n`);
  return plan;
}

if (process.argv[1] && path.resolve(process.argv[1]) === ENTRY) {
  install().catch((err) => { process.stderr.write(`mmw-tools installation: ${err.message}\n`);process.exitCode = 1; });
}
