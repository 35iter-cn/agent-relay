import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureRelayShim, pathWith, relayBinDir, relayShimExists } from "../src/shared/relay-bin.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "relay-bin-"));

test("TC-MB28 the shim points at this daemon's CLI, not at whatever PATH resolves", () => {
  const configDir = tmp();
  const dir = ensureRelayShim({ configDir, cliPath: "/work/src/cli.mjs", execPath: "/bun/bin/bun" });
  assert.equal(dir, relayBinDir(configDir));
  const file = join(dir, "agent-relay");
  assert.equal(readFileSync(file, "utf8"), '#!/bin/sh\nexec /bun/bin/bun /work/src/cli.mjs "$@"\n');
  assert.ok(statSync(file).mode & 0o100, "the shim is executable");
  assert.equal(relayShimExists({ configDir }), true);
});

test("TC-MB29 re-ensuring keeps one shim and rewrites it when the CLI moves", () => {
  const configDir = tmp();
  ensureRelayShim({ configDir, cliPath: "/work/src/cli.mjs", execPath: "/bun/bin/bun" });
  const file = join(relayBinDir(configDir), "agent-relay");
  writeFileSync(file, "stale");
  ensureRelayShim({ configDir, cliPath: "/new/src/cli.mjs", execPath: "/bun/bin/bun" });
  assert.match(readFileSync(file, "utf8"), /\/new\/src\/cli\.mjs/);
});

test("TC-MB30 pathWith puts the shim first and never doubles a separator", () => {
  assert.equal(pathWith("/cfg/bin", "/usr/bin:/bin"), "/cfg/bin:/usr/bin:/bin");
  assert.equal(pathWith("/cfg/bin", ""), "/cfg/bin");
  assert.equal(pathWith(null, "/usr/bin"), "/usr/bin");
});
