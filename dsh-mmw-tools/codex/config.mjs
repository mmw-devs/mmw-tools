import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";

const DEFAULT_CONFIG = fileURLToPath(new URL("../cordis.patch.yml", import.meta.url));
const MAX_CONFIG_BYTES = 256 * 1024;

function object(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value;
}

function endpoint(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required`);
  let url;
  try { url = new URL(value); } catch { throw new Error(`${label} must be an absolute URL`); }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error(`${label} requires HTTPS (HTTP is allowed only on loopback)`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${label} cannot contain credentials, query parameters, or a fragment`);
  }
  return value;
}

function paths(value, label, { nonempty = false } = {}) {
  if (!Array.isArray(value) || (nonempty && value.length === 0)) {
    throw new Error(`${label} must be ${nonempty ? "a nonempty" : "an"} array`);
  }
  for (const entry of value) {
    if (typeof entry !== "string" || !entry.trim() || entry.includes("\0") ||
        path.posix.isAbsolute(entry) || path.win32.isAbsolute(entry) ||
        entry.replaceAll("\\", "/").split("/").includes("..")) {
      throw new Error(`${label} contains an invalid relative path`);
    }
  }
  return value;
}

function pluginConfig(document) {
  if (!Array.isArray(document)) return object(document, "config");
  const rows = document.flatMap((item) => Array.isArray(item?.insert) ? item.insert : []);
  const matches = rows.filter((row) => row?.id === "mmw-tools" || row?.name === "dsh-mmw-tools");
  if (matches.length !== 1) throw new Error("patch must contain exactly one mmw-tools plugin row");
  return object(matches[0].config, "mmw-tools config");
}

/** Parse data-only YAML/JSON; the Codex host always enforces its own gates. */
export async function loadConfig({ workspace, configFile } = {}) {
  if (typeof workspace !== "string" || !path.isAbsolute(workspace)) {
    throw new Error("--workspace must be an explicit absolute directory");
  }
  const fixedWorkspace = await realpath(workspace);
  if (!(await stat(fixedWorkspace)).isDirectory()) throw new Error("workspace must be a directory");
  if (configFile !== undefined && (typeof configFile !== "string" || !path.isAbsolute(configFile))) {
    throw new Error("--config must be an absolute path");
  }
  const source = configFile ?? DEFAULT_CONFIG;
  const info = await stat(source);
  if (!info.isFile() || info.size > MAX_CONFIG_BYTES) throw new Error("config must be a file of at most 256 KiB");
  const bytes = await readFile(source);
  if (bytes.length > MAX_CONFIG_BYTES) throw new Error("config exceeds 256 KiB");
  const doc = parseDocument(bytes.toString("utf8"), { strict: true, uniqueKeys: true, schema: "core" });
  if (doc.errors.length || doc.warnings.length) {
    throw new Error("config must be valid data-only YAML or JSON without custom tags");
  }
  let parsed;
  try { parsed = doc.toJS({ maxAliasCount: 0 }); }
  catch { throw new Error("config YAML aliases are not supported"); }
  const config = structuredClone(pluginConfig(parsed));
  const binding = object(config.repoBinding, "repoBinding");
  if (typeof binding.owner !== "string" || !/^[A-Za-z0-9_.-]+$/.test(binding.owner) ||
      typeof binding.name !== "string" || !/^[A-Za-z0-9_.-]+$/.test(binding.name)) {
    throw new Error("repoBinding must name a GitHub owner and repository");
  }
  paths(binding.allowlistPaths, "repoBinding.allowlistPaths");
  paths(binding.denylistPaths, "repoBinding.denylistPaths");
  if (!binding.preflight || binding.preflight.enabled !== true ||
      typeof binding.preflight.cmd !== "string" || !binding.preflight.cmd.trim()) {
    throw new Error("repoBinding.preflight must remain enabled with an explicit command");
  }
  if (typeof binding.branchPrefix !== "string" || !binding.branchPrefix ||
      binding.branchPrefix === "/" || /[\s\0]/.test(binding.branchPrefix)) {
    throw new Error("repoBinding.branchPrefix is required");
  }
  config.brokerUrl = endpoint(process.env.GHOST_BROKER_URL ?? config.brokerUrl, "brokerUrl");
  const feishu = object(config.feishu, "feishu");
  feishu.authServiceUrl = endpoint(process.env.MMW_TOOLS_AUTH_URL ?? feishu.authServiceUrl, "feishu.authServiceUrl");
  // Preserve the selected operator configuration's path lists and commands.
  // Only the adapter's fixed workspace and mandatory security gates override it.
  config.workingDir = fixedWorkspace;
  config.enabled = true;
  config.feishu = { ...feishu, enabled: true, gateScope: "mmw-tools" };
  config.workspaceGuard = { ...config.workspaceGuard, enabled: true, onUnavailable: "deny" };
  delete config.workspaceGuard.allowPaths;
  return config;
}
