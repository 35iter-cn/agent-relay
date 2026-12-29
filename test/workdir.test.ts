import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkerFactory } from "../src/adapters/workers/factory.ts";
import { usableWorkdir } from "../src/adapters/workers/workdir.ts";
import { resetGrokPoolManagers } from "../src/adapters/workers/grok.ts";
import { resetClaudePoolManagers } from "../src/adapters/workers/claude.ts";
import { resetOpencodeServerManagers } from "../src/adapters/workers/opencode.ts";
import { setLog } from "../src/application/shared/log.ts";

async function spawnedCwd(kind, cwd) {
  let seen;
  const spawn = (_bin, _args, options) => {
    seen = options.cwd;
    throw new Error("spawn-captured");
  };
  try {
    const worker = createWorkerFactory({ kind })({
      session: `workdir-${kind}`,
      cwd,
      env: {},
      deps: { spawn },
    });
    await worker.state();
  } catch {}
  await resetGrokPoolManagers();
  await resetClaudePoolManagers();
  await resetOpencodeServerManagers();
  return seen;
}

test("TC-WD1 every harness starts in the configured directory when it exists", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-workdir-"));
  for (const kind of ["pi", "omp", "grok", "claude", "opencode"]) {
    assert.equal(await spawnedCwd(kind, dir), dir, kind);
  }
});

test("TC-WD2 every harness falls back to the temp directory when the workdir is unusable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-workdir-"));
  const file = join(dir, "file");
  writeFileSync(file, "");
  for (const kind of ["pi", "omp", "grok", "claude", "opencode"]) {
    assert.equal(await spawnedCwd(kind, join(dir, "missing")), tmpdir(), kind);
    assert.equal(await spawnedCwd(kind, file), tmpdir(), kind);
  }
});

test("TC-WD3 the workdir is checked on each start and a fallback is logged", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "relay-workdir-")), "code");
  const logs = [];
  const previous = setLog((level, ...parts) => logs.push([level, ...parts].join(" ")));
  try {
    assert.equal(await spawnedCwd("pi", dir), tmpdir());
    mkdirSync(dir);
    assert.equal(await spawnedCwd("pi", dir), dir);
    rmSync(dir, { recursive: true });
    assert.equal(await spawnedCwd("pi", dir), tmpdir());
    assert.equal(usableWorkdir(undefined), undefined);
  } finally {
    setLog(previous);
  }
  const line = `warn workdir-fallback ${dir} -> ${tmpdir()}`;
  assert.deepEqual(
    logs.filter((entry) => entry.includes("workdir-fallback")),
    [line, line],
  );
});
