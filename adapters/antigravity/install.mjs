#!/usr/bin/env node
/**
 * Installs the `mmw-tools` Antigravity plugin bundle into a plugin directory
 * (default: ~/.gemini/config/plugins/mmw-tools).
 *
 * Zero third-party dependencies. Never reads or edits ~/.gemini/config/config.json.
 */
import { constants, realpathSync } from "node:fs";
import {
  access,
  copyFile,
  cp,
  mkdir,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const ENTRY = fileURLToPath(import.meta.url);
const ADAPTER_DIR = path.dirname(ENTRY);

const HELP = `mmw-tools Antigravity 插件安装器

用法:
  node install.mjs [选项]

选项:
  --target <dir>            插件安装目录（默认: ~/.gemini/config/plugins/mmw-tools）
  --workspace <dir>         可选。显式绑定工作区绝对路径（Antigravity 全局插件默认 cwd 为插件目录且不发送 MCP roots，受管仓库推荐显式指定）
  --data-dir <dir>          可选。独立状态目录（必须为绝对路径）
  --auth-url <url>          可选。覆盖 auth core 地址
  --broker-url <url>        可选。覆盖 broker 地址
  --no-browser              禁止运行时自动拉起浏览器
  --dry-run                 只打印安装计划 JSON，不写入目标目录
  --help, -h                显示帮助
`;

async function pathExists(target) {
  try {
    await access(target, constants.R_OK);
    return true;
  } catch {
    return false;
  }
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
      target: { type: "string" },
      workspace: { type: "string" },
      "data-dir": { type: "string" },
      "auth-url": { type: "string" },
      "broker-url": { type: "string" },
      "no-browser": { type: "boolean" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });

  if (values.help) {
    return { help: true };
  }

  const target = values.target ?? path.join(homedir(), ".gemini", "config", "plugins", "mmw-tools");
  if (!path.isAbsolute(target)) {
    throw new Error("--target must be an absolute path");
  }
  if (values.workspace !== undefined && !path.isAbsolute(values.workspace)) {
    throw new Error("--workspace must be an absolute path");
  }
  if (values["data-dir"] !== undefined && !path.isAbsolute(values["data-dir"])) {
    throw new Error("--data-dir must be an absolute path");
  }

  return {
    help: false,
    target: path.resolve(target),
    workspace: values.workspace,
    dataDir: values["data-dir"],
    authUrl: values["auth-url"],
    brokerUrl: values["broker-url"],
    noBrowser: Boolean(values["no-browser"]),
    dryRun: Boolean(values["dry-run"]),
  };
}

export async function buildInstallPlan(options, deps = {}) {
  const baseDir = deps.baseDir ?? ADAPTER_DIR;
  const execPath = deps.execPath ?? process.execPath;
  const targetDir = path.resolve(options.target);

  const bundledRuntimeDir = path.join(baseDir, "runtime");
  const bundledCli = path.join(bundledRuntimeDir, "cli.js");
  const repoCli = path.resolve(baseDir, "..", "..", "packages", "mcp-runtime", "dist", "cli.js");

  const useBundledRuntime = await pathExists(bundledCli);
  let cliPath;
  if (useBundledRuntime) {
    cliPath = path.join(targetDir, "runtime", "cli.js");
  } else if (await pathExists(repoCli)) {
    cliPath = await realpath(repoCli);
  } else {
    throw new Error(
      `Could not locate mmw-tools runtime cli.js. Checked:\n  - ${bundledCli}\n  - ${repoCli}\nBuild packages/core and packages/mcp-runtime first, or use a release bundle.`
    );
  }

  const bundledSkill = path.join(baseDir, "skills", "race-ops-ops", "SKILL.md");
  const repoSkill = path.resolve(baseDir, "..", "..", "skills", "race-ops-ops", "SKILL.md");
  let skillSource;
  if (await pathExists(bundledSkill)) {
    skillSource = bundledSkill;
  } else if (await pathExists(repoSkill)) {
    skillSource = repoSkill;
  } else {
    throw new Error(
      `Could not locate shared race-ops-ops SKILL.md. Checked:\n  - ${bundledSkill}\n  - ${repoSkill}`
    );
  }

  const serverArgs = [cliPath, "serve", "--adapter", "antigravity"];
  if (options.workspace) {
    const resolvedWorkspace = await existingDirectory(options.workspace, "workspace");
    serverArgs.push("--workspace", resolvedWorkspace);
  }
  if (options.dataDir) {
    serverArgs.push("--data-dir", path.resolve(options.dataDir));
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

  return {
    adapter: "antigravity",
    target: targetDir,
    useBundledRuntime,
    bundledRuntimeDir: useBundledRuntime ? bundledRuntimeDir : null,
    skillSource,
    mcpConfig: {
      mcpServers: {
        mcp: {
          command: execPath,
          args: serverArgs,
        },
      },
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
  const baseDir = deps.baseDir ?? ADAPTER_DIR;
  const plan = await buildInstallPlan(options, deps);
  if (options.dryRun) {
    out(`${JSON.stringify(plan, null, 2)}\n`);
    return plan;
  }

  await mkdir(path.join(plan.target, "rules"), { recursive: true });
  await mkdir(path.join(plan.target, "skills", "race-ops-ops"), { recursive: true });

  await copyFile(path.join(baseDir, "plugin.json"), path.join(plan.target, "plugin.json"));
  await copyFile(
    path.join(baseDir, "rules", "AGENTS.md"),
    path.join(plan.target, "rules", "AGENTS.md")
  );
  await copyFile(
    plan.skillSource,
    path.join(plan.target, "skills", "race-ops-ops", "SKILL.md")
  );
  if (plan.useBundledRuntime && plan.bundledRuntimeDir) {
    await cp(plan.bundledRuntimeDir, path.join(plan.target, "runtime"), {
      recursive: true,
      force: true,
    });
  }

  await writeFile(
    path.join(plan.target, "mcp_config.json"),
    `${JSON.stringify(plan.mcpConfig, null, 2)}\n`,
    "utf8"
  );

  const cliPath = plan.mcpConfig.mcpServers.mcp.args[0];
  const workspaceHint = options.workspace
    ? ""
    : `Note: No --workspace was passed. Antigravity launches global plugin MCP servers with cwd set to the plugin directory (unmanaged by default).\n` +
      `To bind a managed repo, re-run with \`--workspace /path/to/<repo>\` or \`--workspace ~/.mmw-tools/workspaces/<owner>/<repo>\`, or edit ${path.join(plan.target, "mcp_config.json")} (Antigravity hot-reloads MCP servers automatically).\n`;
  out(
    `Installed mmw-tools Antigravity plugin to ${plan.target}\n` +
      `Manage/enable it in Antigravity Customizations / Plugins UI (directory: ${path.basename(plan.target)}).\n` +
      workspaceHint +
      `Sign in with \`node "${cliPath}" login\` or call \`mmw_tools_status\` for the local auth page URL.\n`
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
    process.stderr.write(
      `mmw-tools antigravity install error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exitCode = 1;
  });
}
