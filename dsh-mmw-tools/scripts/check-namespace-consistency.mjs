#!/usr/bin/env node
/**
 * Verifies namespace and single-version SSOT consistency across:
 *   - root package.json                    (authoritative version)
 *   - packages/core/package.json           (version)
 *   - packages/core/src/constants.ts       (CORE_VERSION, PLUGIN_ID, TOOL_NAMESPACE)
 *   - packages/mcp-runtime/package.json    (version)
 *   - dsh-mmw-tools/package.json           (name, version)
 *   - dsh-mmw-tools/cordis.patch.yml       (- id:, name:)
 *   - dsh-mmw-tools/src/const.ts           (PLUGIN_DISPLAY_NAME)
 *   - dsh-mmw-tools/lib/client.js          (__ModuleLoader__ id)
 *   - adapters/codex/.codex-plugin/plugin.json (name, version, skills)
 *   - .agents/plugins/marketplace.json     (plugins[0].name, source.path)
 *   - adapters/antigravity/plugin.json     (name, version, allowed keys, suggestedPrompts)
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DSH_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(DSH_ROOT, "..");

function readConstExports(file) {
  if (!existsSync(file)) return {};
  const src = readFileSync(file, "utf8");
  const out = {};
  const re = /export const (\w+)\s*=\s*"([^"]*)"/g;
  for (let m; (m = re.exec(src)); ) {
    out[m[1]] = m[2];
  }
  return out;
}

function readCordisPatch(file) {
  if (!existsSync(file)) return { id: null, name: null };
  const text = readFileSync(file, "utf8");
  const idMatch = text.match(/-\s*id:\s*([A-Za-z0-9_-]+)/);
  const afterId = idMatch ? text.slice(text.indexOf(idMatch[0]) + idMatch[0].length) : "";
  const nameMatch = afterId.match(/\bname:\s*([A-Za-z0-9._-]+)/);
  return {
    id: idMatch ? idMatch[1] : null,
    name: nameMatch ? nameMatch[1] : null,
  };
}

function readJson(file) {
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8"));
}

function clientBundleShapeOk(file, pluginId) {
  if (!existsSync(file)) return null;
  const src = readFileSync(file, "utf8");
  const loaderBody = src.match(/window\.__ModuleLoader__\.load\(\s*\{([^}]+)\}/);
  if (!loaderBody) return false;
  return new RegExp(`id:\\s*["']${pluginId}["']`).test(loaderBody[1]);
}

const rootPkg = readJson(path.join(REPO_ROOT, "package.json"));
const corePkg = readJson(path.join(REPO_ROOT, "packages", "core", "package.json"));
const mcpRuntimePkg = readJson(path.join(REPO_ROOT, "packages", "mcp-runtime", "package.json"));
const dshPkg = readJson(path.join(DSH_ROOT, "package.json"));
const codexPlugin = readJson(path.join(REPO_ROOT, "adapters", "codex", ".codex-plugin", "plugin.json"));
const marketplace = readJson(path.join(REPO_ROOT, ".agents", "plugins", "marketplace.json"));
const antigravityPlugin = readJson(path.join(REPO_ROOT, "adapters", "antigravity", "plugin.json"));
const coreConsts = readConstExports(path.join(REPO_ROOT, "packages", "core", "src", "constants.ts"));
const dshConsts = readConstExports(path.join(DSH_ROOT, "src", "const.ts"));
const cordis = readCordisPatch(path.join(DSH_ROOT, "cordis.patch.yml"));

const ANTIGRAVITY_ALLOWED_KEYS = new Set([
  "name",
  "description",
  "logo",
  "suggestedPrompts",
  "displayName",
  "version",
  "author",
  "homepage",
  "repository",
  "disabled",
]);
const antigravityUnknownKeys = antigravityPlugin
  ? Object.keys(antigravityPlugin).filter((k) => !ANTIGRAVITY_ALLOWED_KEYS.has(k))
  : ["<missing>"];

const expectedVersion = rootPkg?.version ?? null;
const checks = [
  {
    label: "cordis.patch.yml `- id:` matches core PLUGIN_ID",
    actual: cordis.id,
    expected: coreConsts.PLUGIN_ID,
  },
  {
    label: "cordis.patch.yml `name:` matches dsh src/const.ts PLUGIN_DISPLAY_NAME",
    actual: cordis.name,
    expected: dshConsts.PLUGIN_DISPLAY_NAME,
  },
  {
    label: "dsh package.json `name` matches PLUGIN_DISPLAY_NAME",
    actual: dshPkg?.name ?? null,
    expected: dshConsts.PLUGIN_DISPLAY_NAME,
  },
  {
    label: "core TOOL_NAMESPACE starts with mcp__<PLUGIN_ID>__",
    actual: coreConsts.TOOL_NAMESPACE,
    expected: `mcp__${coreConsts.PLUGIN_ID}__`,
  },
  {
    label: "packages/core package.json version matches root package.json",
    actual: corePkg?.version ?? null,
    expected: expectedVersion,
  },
  {
    label: "packages/core CORE_VERSION matches root package.json",
    actual: coreConsts.CORE_VERSION ?? null,
    expected: expectedVersion,
  },
  {
    label: "packages/mcp-runtime package.json version matches root package.json",
    actual: mcpRuntimePkg?.version ?? null,
    expected: expectedVersion,
  },
  {
    label: "dsh-mmw-tools package.json version matches root package.json",
    actual: dshPkg?.version ?? null,
    expected: expectedVersion,
  },
  {
    label: "lib/client.js exists and registers id=dsh-mmw-tools",
    actual: clientBundleShapeOk(path.join(DSH_ROOT, "lib", "client.js"), "dsh-mmw-tools"),
    expected: true,
  },
  {
    label: "adapters/codex/.codex-plugin/plugin.json name matches PLUGIN_ID",
    actual: codexPlugin?.name ?? null,
    expected: coreConsts.PLUGIN_ID,
  },
  {
    label: "adapters/codex/.codex-plugin/plugin.json version matches root package.json",
    actual: codexPlugin?.version ?? null,
    expected: expectedVersion,
  },
  {
    label: "adapters/codex/.codex-plugin/plugin.json skills points to ./skills/",
    actual: codexPlugin?.skills ?? null,
    expected: "./skills/",
  },
  {
    label: ".agents/plugins/marketplace.json plugins[0].name matches PLUGIN_ID",
    actual: marketplace?.plugins?.[0]?.name ?? null,
    expected: coreConsts.PLUGIN_ID,
  },
  {
    label: ".agents/plugins/marketplace.json plugins[0].source.path points to ./adapters/codex",
    actual: marketplace?.plugins?.[0]?.source?.path ?? null,
    expected: "./adapters/codex",
  },
  {
    label: "adapters/antigravity/plugin.json name matches PLUGIN_ID",
    actual: antigravityPlugin?.name ?? null,
    expected: coreConsts.PLUGIN_ID,
  },
  {
    label: "adapters/antigravity/plugin.json version matches root package.json",
    actual: antigravityPlugin?.version ?? null,
    expected: expectedVersion,
  },
  {
    label: "adapters/antigravity/plugin.json uses only allowed top-level keys",
    actual: antigravityUnknownKeys.length,
    expected: 0,
  },
  {
    label: "adapters/antigravity/plugin.json has at most 3 suggestedPrompts",
    actual: Array.isArray(antigravityPlugin?.suggestedPrompts)
      ? antigravityPlugin.suggestedPrompts.length <= 3
      : true,
    expected: true,
  },
];

let pass = 0;
let fail = 0;
for (const c of checks) {
  if (c.actual === c.expected) {
    pass++;
    console.log(`  PASS  ${c.label}`);
  } else {
    fail++;
    console.error(`  FAIL  ${c.label}`);
    console.error(`        expected: ${JSON.stringify(c.expected)}`);
    console.error(`        actual:   ${JSON.stringify(c.actual)}`);
  }
}

console.log(`\n${pass} pass, ${fail} fail`);
if (fail > 0) process.exit(1);
