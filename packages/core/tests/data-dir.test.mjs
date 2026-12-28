import assert from "node:assert/strict";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { DEFAULT_DATA_DIR_NAME, DSH_LEGACY_DATA_DIR_NAME, resolveDataDir } from "../dist/index.js";

test("resolveDataDir defaults to ~/.mmw-tools when unset", () => {
  const prev = process.env.MMW_TOOLS_DATA_DIR;
  delete process.env.MMW_TOOLS_DATA_DIR;
  try {
    assert.equal(resolveDataDir(), path.join(homedir(), DEFAULT_DATA_DIR_NAME));
    assert.equal(
      resolveDataDir({ defaultDirName: DSH_LEGACY_DATA_DIR_NAME }),
      path.join(homedir(), DSH_LEGACY_DATA_DIR_NAME)
    );
  } finally {
    if (prev === undefined) delete process.env.MMW_TOOLS_DATA_DIR;
    else process.env.MMW_TOOLS_DATA_DIR = prev;
  }
});

test("resolveDataDir honors MMW_TOOLS_DATA_DIR when absolute", () => {
  const prev = process.env.MMW_TOOLS_DATA_DIR;
  const custom = path.resolve(path.sep, "tmp", "mmw-tools-custom-dir");
  process.env.MMW_TOOLS_DATA_DIR = custom;
  try {
    assert.equal(resolveDataDir(), path.normalize(custom));
    const override = path.resolve(path.sep, "tmp", "mmw-tools-explicit-dir");
    assert.equal(resolveDataDir({ dataDir: override }), path.normalize(override));
  } finally {
    if (prev === undefined) delete process.env.MMW_TOOLS_DATA_DIR;
    else process.env.MMW_TOOLS_DATA_DIR = prev;
  }
});

test("resolveDataDir rejects relative MMW_TOOLS_DATA_DIR", () => {
  const prev = process.env.MMW_TOOLS_DATA_DIR;
  process.env.MMW_TOOLS_DATA_DIR = "relative/path";
  try {
    assert.throws(() => resolveDataDir(), /absolute/i);
  } finally {
    if (prev === undefined) delete process.env.MMW_TOOLS_DATA_DIR;
    else process.env.MMW_TOOLS_DATA_DIR = prev;
  }
});
