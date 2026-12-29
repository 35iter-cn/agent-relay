import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  acquireInstanceLock,
  isLockHolderAlive,
  isProcessAlive,
  lockFileFor,
  parseLock,
  readLock,
} from "../src/adapters/shared/instance-lock.ts";

function dir() {
  return mkdtempSync(join(tmpdir(), "relay-lock-"));
}

test("the first instance takes the lock and writes its pid", () => {
  const base = dir();
  const lock = acquireInstanceLock({ dir: base, pid: 4242, readStartTicks: () => "100" });
  assert.ok(lock);
  assert.equal(lock.file, join(base, "serve-slack.pid"));
  assert.equal(readFileSync(lock.file, "utf8"), "4242 100\n");
  if (process.platform !== "win32") {
    assert.equal(statSync(lock.file).mode & 0o777, 0o600);
    assert.equal(statSync(base).mode & 0o777, 0o700);
  }
});

test("a lock without a start time is written as the bare pid", () => {
  const base = dir();
  const lock = acquireInstanceLock({ dir: base, pid: 4242, readStartTicks: () => null });
  assert.ok(lock);
  assert.equal(readFileSync(lock.file, "utf8"), "4242\n");
  assert.deepEqual(readLock(base), { pid: 4242, startTicks: null });
});

test("parseLock reads both formats and refuses nonsense", () => {
  assert.deepEqual(parseLock("4242 100\n"), { pid: 4242, startTicks: "100" });
  assert.deepEqual(parseLock("4242\n"), { pid: 4242, startTicks: null });
  assert.equal(parseLock(""), null);
  assert.equal(parseLock("0 100"), null);
  assert.equal(parseLock("abc 100"), null);
});

test("a live holder blocks a second instance", () => {
  const base = dir();
  assert.ok(acquireInstanceLock({ dir: base, pid: 4242, alive: () => true }));
  assert.equal(acquireInstanceLock({ dir: base, pid: 5151, alive: () => true }), null);
});

test("a stale pid file is reclaimed", () => {
  const base = dir();
  writeFileSync(lockFileFor(base), "999999\n");
  const lock = acquireInstanceLock({
    dir: base,
    pid: 5151,
    alive: () => false,
    readStartTicks: () => null,
  });
  assert.ok(lock);
  assert.equal(readFileSync(lock.file, "utf8"), "5151\n");
});

test("TC-IL1 a recycled pid no longer counts as the lock holder", () => {
  const base = dir();
  writeFileSync(lockFileFor(base), "515 100\n");
  assert.equal(
    isLockHolderAlive(
      { pid: 515, startTicks: "100" },
      { probe: () => true, readStartTicks: () => "900" },
    ),
    false,
  );
  assert.equal(
    isLockHolderAlive(
      { pid: 515, startTicks: "100" },
      { probe: () => true, readStartTicks: () => "100" },
    ),
    true,
  );
  const lock = acquireInstanceLock({
    dir: base,
    pid: 7777,
    alive: (holder) =>
      isLockHolderAlive(holder, { probe: () => true, readStartTicks: () => "900" }),
    readStartTicks: () => "1200",
  });
  assert.ok(lock);
  assert.equal(readFileSync(lock.file, "utf8"), "7777 1200\n");
});

test("TC-IL2 a dead holder is never a live holder", () => {
  const probe = () => {
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  };
  assert.equal(
    isLockHolderAlive({ pid: 515, startTicks: "100" }, { probe, readStartTicks: () => "100" }),
    false,
  );
});

test("TC-IL3 a lock without a start time falls back to the pid probe", () => {
  assert.equal(
    isLockHolderAlive(
      { pid: 515, startTicks: null },
      { probe: () => true, readStartTicks: () => "900" },
    ),
    true,
  );
  assert.equal(
    isLockHolderAlive(
      { pid: 515, startTicks: "100" },
      { probe: () => true, readStartTicks: () => null },
    ),
    true,
  );
});

test("the lock is released cleanly", () => {
  const base = dir();
  const held = acquireInstanceLock({ dir: base, pid: 4242, alive: () => true });
  assert.ok(held);
  held.release();
  assert.equal(existsSync(held.file), false);
  assert.ok(acquireInstanceLock({ dir: base, pid: 7777, alive: () => true }));
});

test("TC-IL4 reentering with the same pid keeps the lock", () => {
  const base = dir();
  assert.ok(acquireInstanceLock({ dir: base, pid: 4242, readStartTicks: () => "100" }));
  const again = acquireInstanceLock({
    dir: base,
    pid: 4242,
    alive: () => false,
    readStartTicks: () => "100",
  });
  assert.ok(again);
});

test("the default liveness probe treats missing and own pids correctly", () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(999999), false);
  assert.equal(isProcessAlive(0), false);
});
