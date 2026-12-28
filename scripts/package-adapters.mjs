#!/usr/bin/env node
/**
 * Builds self-contained, symlink-free release bundles for Codex and Antigravity.
 *
 * Usage:
 *   node scripts/package-adapters.mjs --out <dir> [--skip-build] [--archive] [--targets codex,antigravity]
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

const SKIP_DEPS = new Set(["@mmw-devs/mmw-tools-core", "typescript"]);
const VALID_TARGETS = new Set(["codex", "antigravity"]);

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function shouldSkipDep(name) {
  return SKIP_DEPS.has(name) || name.startsWith("@types/");
}

function findPackageDir(fromDir, pkgName) {
  const parts = pkgName.split("/");
  let current = path.resolve(fromDir);
  for (;;) {
    const candidate = path.join(current, "node_modules", ...parts);
    if (existsSync(path.join(candidate, "package.json"))) {
      return realpathSync(candidate);
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function copyPackageClean(srcDir, destDir) {
  mkdirSync(path.dirname(destDir), { recursive: true });
  cpSync(srcDir, destDir, {
    recursive: true,
    dereference: true,
    force: true,
    filter: (source) => {
      const rel = path.relative(srcDir, source);
      if (!rel) return true;
      const segments = rel.split(path.sep);
      return !segments.includes("node_modules");
    },
  });
}

function buildSelfContainedRuntime(runtimeDir, version) {
  const coreDir = path.join(REPO_ROOT, "packages", "core");
  const mcpDir = path.join(REPO_ROOT, "packages", "mcp-runtime");
  const mcpDistDir = path.join(mcpDir, "dist");
  const coreDistDir = path.join(coreDir, "dist");

  if (!existsSync(path.join(mcpDistDir, "cli.js"))) {
    throw new Error(`Missing built CLI: ${path.join(mcpDistDir, "cli.js")}`);
  }
  if (!existsSync(path.join(coreDistDir, "index.js"))) {
    throw new Error(`Missing built core: ${path.join(coreDistDir, "index.js")}`);
  }

  mkdirSync(runtimeDir, { recursive: true });
  cpSync(mcpDistDir, runtimeDir, { recursive: true, force: true });
  writeFileSync(
    path.join(runtimeDir, "package.json"),
    `${JSON.stringify(
      {
        name: "@mmw-devs/mmw-tools-runtime",
        version,
        type: "module",
        private: true,
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  // Embed @mmw-devs/mmw-tools-core without symlinks.
  const destCore = path.join(runtimeDir, "node_modules", "@mmw-devs", "mmw-tools-core");
  mkdirSync(path.join(destCore, "dist"), { recursive: true });
  cpSync(coreDistDir, path.join(destCore, "dist"), { recursive: true, force: true });
  copyFileSync(path.join(coreDir, "package.json"), path.join(destCore, "package.json"));

  // Copy production dependencies recursively from pnpm's node_modules layout.
  const rootNodeModules = path.join(runtimeDir, "node_modules");
  const rootVersions = new Map();
  const activeStack = new Set();

  function installDeps(sourcePkgDir, destPkgDir, isRoot) {
    const pkg = readJson(path.join(sourcePkgDir, "package.json"));
    const deps = { ...(pkg.dependencies ?? {}) };
    const optionalDeps = { ...(pkg.optionalDependencies ?? {}) };

    const entries = [
      ...Object.keys(deps).map((name) => ({ name, optional: false })),
      ...Object.keys(optionalDeps).map((name) => ({ name, optional: true })),
    ];

    for (const { name, optional } of entries) {
      if (shouldSkipDep(name)) continue;
      const found = findPackageDir(sourcePkgDir, name);
      if (!found) {
        if (optional) continue;
        throw new Error(`Could not resolve dependency "${name}" from ${sourcePkgDir}`);
      }
      const depPkg = readJson(path.join(found, "package.json"));
      const depVersion = depPkg.version ?? "0.0.0";
      const cycleKey = `${destPkgDir}::${name}@${depVersion}`;
      if (activeStack.has(cycleKey)) continue;

      let targetDir;
      const topVersion = rootVersions.get(name);
      if (topVersion === undefined) {
        targetDir = path.join(rootNodeModules, ...name.split("/"));
        rootVersions.set(name, depVersion);
        copyPackageClean(found, targetDir);
      } else if (topVersion === depVersion) {
        // Already placed at top-level with matching version.
        continue;
      } else if (isRoot) {
        throw new Error(
          `Version collision at runtime root for "${name}": ${topVersion} vs ${depVersion}`
        );
      } else {
        targetDir = path.join(destPkgDir, "node_modules", ...name.split("/"));
        if (existsSync(path.join(targetDir, "package.json"))) {
          continue;
        }
        copyPackageClean(found, targetDir);
      }

      activeStack.add(cycleKey);
      try {
        installDeps(found, targetDir, false);
      } finally {
        activeStack.delete(cycleKey);
      }
    }
  }

  installDeps(mcpDir, runtimeDir, true);
}

function smokeCheckBundle(bundleDir, expectedVersion) {
  const cliPath = path.join(bundleDir, "runtime", "cli.js");
  const result = spawnSync(process.execPath, [cliPath, "--version"], {
    cwd: bundleDir,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  if (result.error) {
    throw new Error(`Smoke check failed to spawn for ${bundleDir}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `Smoke check exited ${result.status} for ${bundleDir}:\n${result.stderr}\n${result.stdout}`
    );
  }
  const actual = result.stdout.trim();
  if (actual !== expectedVersion) {
    throw new Error(
      `Smoke check version mismatch for ${bundleDir}: expected ${expectedVersion}, got ${actual}`
    );
  }
}

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function buildCoreAndRuntime() {
  const tscCore = path.join(REPO_ROOT, "dsh-mmw-tools", "node_modules", "typescript", "bin", "tsc");
  const tscMcp = path.join(REPO_ROOT, "packages", "mcp-runtime", "node_modules", "typescript", "bin", "tsc");

  for (const [tsc, tsconfig] of [
    [tscCore, path.join(REPO_ROOT, "packages", "core", "tsconfig.json")],
    [tscMcp, path.join(REPO_ROOT, "packages", "mcp-runtime", "tsconfig.json")],
  ]) {
    const res = spawnSync(process.execPath, [tsc, "-p", tsconfig], {
      cwd: REPO_ROOT,
      stdio: "inherit",
      shell: false,
      windowsHide: true,
    });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error(`TypeScript build failed for ${tsconfig} (exit ${res.status})`);
    }
  }
}

function assembleCodexBundle(bundleDir, version) {
  const srcDir = path.join(REPO_ROOT, "adapters", "codex");
  const sharedSkill = path.join(REPO_ROOT, "skills", "race-ops-ops", "SKILL.md");
  const license = path.join(REPO_ROOT, "dsh-mmw-tools", "LICENSE");

  rmSync(bundleDir, { recursive: true, force: true });
  mkdirSync(path.join(bundleDir, ".codex-plugin"), { recursive: true });
  mkdirSync(path.join(bundleDir, "skills", "mmw-tools-setup"), { recursive: true });
  mkdirSync(path.join(bundleDir, "skills", "race-ops-ops"), { recursive: true });

  copyFileSync(
    path.join(srcDir, ".codex-plugin", "plugin.json"),
    path.join(bundleDir, ".codex-plugin", "plugin.json")
  );
  copyFileSync(path.join(srcDir, "install.mjs"), path.join(bundleDir, "install.mjs"));
  try {
    chmodSync(path.join(bundleDir, "install.mjs"), 0o755);
  } catch {
    // ignore on platforms without POSIX mode bits
  }
  copyFileSync(path.join(srcDir, "README.md"), path.join(bundleDir, "README.md"));
  copyFileSync(license, path.join(bundleDir, "LICENSE"));
  copyFileSync(
    path.join(srcDir, "skills", "mmw-tools-setup", "SKILL.md"),
    path.join(bundleDir, "skills", "mmw-tools-setup", "SKILL.md")
  );
  copyFileSync(sharedSkill, path.join(bundleDir, "skills", "race-ops-ops", "SKILL.md"));

  buildSelfContainedRuntime(path.join(bundleDir, "runtime"), version);
}

function assembleAntigravityBundle(bundleDir, version) {
  const srcDir = path.join(REPO_ROOT, "adapters", "antigravity");
  const sharedSkill = path.join(REPO_ROOT, "skills", "race-ops-ops", "SKILL.md");
  const license = path.join(REPO_ROOT, "dsh-mmw-tools", "LICENSE");

  rmSync(bundleDir, { recursive: true, force: true });
  mkdirSync(path.join(bundleDir, "rules"), { recursive: true });
  mkdirSync(path.join(bundleDir, "skills", "race-ops-ops"), { recursive: true });

  copyFileSync(path.join(srcDir, "plugin.json"), path.join(bundleDir, "plugin.json"));
  copyFileSync(path.join(srcDir, "mcp_config.json"), path.join(bundleDir, "mcp_config.json"));
  copyFileSync(path.join(srcDir, "install.mjs"), path.join(bundleDir, "install.mjs"));
  try {
    chmodSync(path.join(bundleDir, "install.mjs"), 0o755);
  } catch {
    // ignore on platforms without POSIX mode bits
  }
  copyFileSync(path.join(srcDir, "README.md"), path.join(bundleDir, "README.md"));
  copyFileSync(license, path.join(bundleDir, "LICENSE"));
  copyFileSync(path.join(srcDir, "rules", "AGENTS.md"), path.join(bundleDir, "rules", "AGENTS.md"));
  copyFileSync(sharedSkill, path.join(bundleDir, "skills", "race-ops-ops", "SKILL.md"));

  buildSelfContainedRuntime(path.join(bundleDir, "runtime"), version);
}

export function packageAdapters({ outDir, skipBuild = false, archive = false, targets = ["codex", "antigravity"] }) {
  if (!outDir) {
    throw new Error("--out <dir> is required");
  }
  for (const target of targets) {
    if (!VALID_TARGETS.has(target)) {
      throw new Error(`Invalid target "${target}" (expected codex, antigravity)`);
    }
  }

  const rootPkg = readJson(path.join(REPO_ROOT, "package.json"));
  const version = rootPkg.version;
  if (!skipBuild) {
    buildCoreAndRuntime();
  }

  const resolvedOut = path.resolve(outDir);
  mkdirSync(resolvedOut, { recursive: true });

  const bundles = [];
  const archives = [];

  for (const target of targets) {
    const bundleName = `mmw-tools-${target}-v${version}`;
    const bundleDir = path.join(resolvedOut, bundleName);
    if (target === "codex") {
      assembleCodexBundle(bundleDir, version);
    } else {
      assembleAntigravityBundle(bundleDir, version);
    }
    smokeCheckBundle(bundleDir, version);
    bundles.push({ target, name: bundleName, dir: bundleDir });

    if (archive) {
      const archiveName = `${bundleName}.tar.gz`;
      const archivePath = path.join(resolvedOut, archiveName);
      const res = spawnSync("tar", ["-czf", archivePath, "-C", resolvedOut, bundleName], {
        stdio: "inherit",
        shell: false,
        windowsHide: true,
      });
      if (res.error) throw res.error;
      if (res.status !== 0) {
        throw new Error(`tar failed for ${bundleName} (exit ${res.status})`);
      }
      archives.push({ name: archiveName, path: archivePath, sha256: sha256File(archivePath) });
    }
  }

  let sumsPath = null;
  if (archive && archives.length > 0) {
    sumsPath = path.join(resolvedOut, "SHA256SUMS.txt");
    const content = archives.map((a) => `${a.sha256}  ${a.name}`).join("\n") + "\n";
    writeFileSync(sumsPath, content, "utf8");
  }

  return { version, outDir: resolvedOut, bundles, archives, sumsPath };
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      out: { type: "string" },
      "skip-build": { type: "boolean" },
      archive: { type: "boolean" },
      targets: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });

  if (values.help) {
    process.stdout.write(
      `Usage: node scripts/package-adapters.mjs --out <dir> [--skip-build] [--archive] [--targets codex,antigravity]\n`
    );
    process.exit(0);
  }

  const targets = values.targets
    ? values.targets
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : ["codex", "antigravity"];

  try {
    const result = packageAdapters({
      outDir: values.out,
      skipBuild: Boolean(values["skip-build"]),
      archive: Boolean(values.archive),
      targets,
    });
    for (const b of result.bundles) {
      process.stdout.write(`packaged ${b.target}: ${b.dir}\n`);
    }
    for (const a of result.archives) {
      process.stdout.write(`archived ${a.name} (${a.sha256})\n`);
    }
    if (result.sumsPath) {
      process.stdout.write(`wrote checksums: ${result.sumsPath}\n`);
    }
  } catch (err) {
    process.stderr.write(`package-adapters error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
