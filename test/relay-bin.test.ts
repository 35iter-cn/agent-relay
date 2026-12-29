import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureRelayShim, pathWith, relayBinDir } from "../src/adapters/workers/relay-bin.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "relay-bin-"));
const posix = process.platform === "win32" ? "linux" : process.platform;
const windows = process.platform === "win32" ? "win32" : "win32";

test("TC-MB28 the shim points at this daemon's CLI, not at whatever PATH resolves", () => {
  const configDir = tmp();
  const dir = ensureRelayShim({
    configDir,
    cliPath: "/work/src/cli/cli.mjs",
    execPath: "/bun/bin/bun",
    platform: posix,
  });
  assert.equal(dir, relayBinDir(configDir));
  const file = join(dir, "agent-relay");
  assert.equal(
    readFileSync(file, "utf8"),
    '#!/bin/sh\nexec /bun/bin/bun /work/src/cli/cli.mjs "$@"\n',
  );
  if (process.platform !== "win32")
    assert.ok(statSync(file).mode & 0o100, "the shim is executable");
});

test("TC-MB29 re-ensuring keeps one shim and rewrites it when the CLI moves", () => {
  const configDir = tmp();
  ensureRelayShim({
    configDir,
    cliPath: "/work/src/cli/cli.mjs",
    execPath: "/bun/bin/bun",
    platform: posix,
  });
  const file = join(relayBinDir(configDir), posix === "win32" ? "agent-relay.cmd" : "agent-relay");
  writeFileSync(file, "stale");
  ensureRelayShim({
    configDir,
    cliPath: "/new/src/cli/cli.mjs",
    execPath: "/bun/bin/bun",
    platform: posix,
  });
  assert.match(readFileSync(file, "utf8"), /\/new\/src\/cli\/cli\.mjs/);
});

test("TC-MB30 pathWith puts the shim first and never doubles a separator", () => {
  assert.equal(pathWith("/cfg/bin", "/usr/bin:/bin", ":"), "/cfg/bin:/usr/bin:/bin");
  assert.equal(pathWith("/cfg/bin", "", ":"), "/cfg/bin");
  assert.equal(pathWith(null, "/usr/bin", ":"), "/usr/bin");
  assert.equal(pathWith("C:/cfg/bin", "C:/Windows", ";"), "C:/cfg/bin;C:/Windows");
});

test("TC-MB31 the default shim path is this tree's own index.ts, pinned by the module, not argv", () => {
  const configDir = tmp();
  const savedArgv = process.argv[1];
  process.argv[1] = "/somewhere/else/cli.mjs";
  try {
    ensureRelayShim({ configDir, platform: posix });
  } finally {
    process.argv[1] = savedArgv;
  }
  const expected = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "main.ts");
  const file = join(relayBinDir(configDir), posix === "win32" ? "agent-relay.cmd" : "agent-relay");
  if (posix === "win32") {
    assert.equal(
      readFileSync(file, "utf8"),
      `@echo off\r\n"${process.execPath}" "${expected}" %*\r\n`,
    );
  } else {
    assert.equal(
      readFileSync(file, "utf8"),
      `#!/bin/sh\nexec ${process.execPath} ${expected} "$@"\n`,
    );
  }
});

test("TC-MB32 windows gets a .cmd shim next to the bun invocation", () => {
  const configDir = tmp();
  ensureRelayShim({
    configDir,
    cliPath: "C:/work/src/cli/cli.mjs",
    execPath: "C:/bun/bun.exe",
    platform: windows,
  });
  const file = join(relayBinDir(configDir), "agent-relay.cmd");
  assert.ok(existsSync(file));
  assert.equal(
    readFileSync(file, "utf8"),
    '@echo off\r\n"C:/bun/bun.exe" "C:/work/src/cli/cli.mjs" %*\r\n',
  );
});
