import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { PLATFORM } from "../config.mjs";
import { ensurePrivateDir } from "../shared/fs.mjs";

export function lockFileFor(dir) {
  return join(dir, `serve-${PLATFORM}.pid`);
}

export function isProcessAlive(pid, probe = (target) => process.kill(target, 0)) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    probe(pid);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function acquireInstanceLock({ dir, pid = process.pid, alive = isProcessAlive, read = readFileSync, remove = unlinkSync, open = openSync, write = writeFileSync, close = closeSync } = {}) {
  ensurePrivateDir(dir);
  const file = lockFileFor(dir);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = open(file, "wx", 0o600);
      write(fd, `${pid}\n`);
      close(fd);
      return { file, pid, release: () => { try { remove(file); } catch {} } };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const holder = Number(String(read(file, "utf8")).trim());
      if (holder === pid) return { file, pid, release: () => { try { remove(file); } catch {} } };
      if (alive(holder)) return null;
      try { remove(file); } catch {}
    }
  }
  return null;
}

/** The pid the lock names, or null when there is no lock to read. */
export function readLock(dir) {
  try {
    const pid = Number(readFileSync(lockFileFor(dir), "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The first live pid the lock names within the timeout, or null. */
export async function waitForLock(dir, timeoutMs, { sleep: wait = sleep, pollMs = 250, read = readLock, alive = isProcessAlive } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pid = read(dir);
    if (pid && alive(pid)) return pid;
    if (Date.now() >= deadline) return null;
    await wait(pollMs);
  }
}

/** True once the lock names nobody, within the timeout. */
export async function waitLockGone(dir, timeoutMs, { sleep: wait = sleep, pollMs = 250, read = readLock, alive = isProcessAlive } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pid = read(dir);
    if (!pid || !alive(pid)) return true;
    if (Date.now() >= deadline) return false;
    await wait(pollMs);
  }
}
