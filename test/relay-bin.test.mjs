import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureRelayShim, pathWith, relayBinDir } from "../src/shared/relay-bin.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "relay-bin-"));

test("TC-MB28 the shim points at this daemon's CLI, not at whatever PATH resolves", () => {
  const configDir = tmp();
  const dir = ensureRelayShim({ configDir, cliPath: "/work/src/cli.mjs", execPath: "/bun/bin/bun" });
  assert.equal(dir, relayBinDir(configDir));
  const file = join(dir, "agent-relay");
  assert.equal(readFileSync(file, "utf8"), '#!/bin/sh\nexec /bun/bin/bun /work/src/cli.mjs "$@"\n');
  assert.ok(statSync(file).mode & 0o100, "the shim is executable");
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

test("TC-MB31 the default shim path is this tree's own cli.mjs, pinned by the module, not argv", () => {
  const configDir = tmp();
  const savedArgv = process.argv[1];
  process.argv[1] = "/somewhere/else/cli.mjs";
  try {
    ensureRelayShim({ configDir });
  } finally {
    process.argv[1] = savedArgv;
  }
  const expected = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.mjs");
  assert.equal(readFileSync(join(relayBinDir(configDir), "agent-relay"), "utf8"), `#!/bin/sh\nexec ${process.execPath} ${expected} "$@"\n`);
});
