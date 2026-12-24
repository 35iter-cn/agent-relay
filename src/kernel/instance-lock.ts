import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { PLATFORM } from "../infra/config.ts";
import { readProcStartTicks } from "../domain/jobs/lease.ts";
import { ensurePrivateDir } from "../infra/shared/fs.ts";

export function lockFileFor(dir: any) {
  return join(dir, `serve-${PLATFORM}.pid`);
}

export function isProcessAlive(pid: any, probe: any = (target: any) => process.kill(target, 0)) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    probe(pid);
    return true;
  } catch (error: any) {
    return error?.code === "EPERM";
  }
}

export function parseLock(text: any) {
  const [pidPart, ticksPart] = String(text ?? "").trim().split(/\s+/);
  const pid = Number(pidPart);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return { pid, startTicks: ticksPart || null };
}

export function isLockHolderAlive(holder: any, { probe = (target: any) => process.kill(target, 0), readStartTicks = readProcStartTicks }: any = {}) {
  if (!holder?.pid || !isProcessAlive(holder.pid, probe)) return false;
  if (holder.startTicks == null) return true;
  const ticks = readStartTicks(holder.pid);
  if (ticks == null) return isProcessAlive(holder.pid, probe);
  return String(ticks) === String(holder.startTicks);
}

export function acquireInstanceLock({ dir, pid = process.pid, alive = isLockHolderAlive, read = readFileSync, remove = unlinkSync, open = openSync, write = writeFileSync, close = closeSync, readStartTicks = readProcStartTicks }: any = {}) {
  ensurePrivateDir(dir);
  const file = lockFileFor(dir);
  const own = { pid, startTicks: readStartTicks(pid) };
  const text = own.startTicks == null ? `${pid}\n` : `${pid} ${own.startTicks}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = open(file, "wx", 0o600);
      write(fd, text);
      close(fd);
      return { file, pid, release: () => { try { remove(file); } catch {} } };
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
      const holder = parseLock(read(file, "utf8"));
      if (holder && holder.pid === pid) {
        if (holder.startTicks !== own.startTicks) writeFileSync(file, text);
        return { file, pid, release: () => { try { remove(file); } catch {} } };
      }
      if (holder && alive(holder)) return null;
      try { remove(file); } catch {}
    }
  }
  return null;
}

/** The pid and start time the lock names, or null when there is no lock to read. */
export function readLock(dir: any) {
  try {
    return parseLock(readFileSync(lockFileFor(dir), "utf8"));
  } catch {
    return null;
  }
}

const sleep = (ms: any) => new Promise((resolve) => setTimeout(resolve, ms));

/** The first live pid the lock names within the timeout, or null. */
export async function waitForLock(dir: any, timeoutMs: any, { sleep: wait = sleep, pollMs = 250, read = readLock, alive = isLockHolderAlive }: any = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const holder = read(dir);
    if (holder && alive(holder)) return holder.pid;
    if (Date.now() >= deadline) return null;
    await wait(pollMs);
  }
}

/** True once the lock names nobody, within the timeout. */
export async function waitLockGone(dir: any, timeoutMs: any, { sleep: wait = sleep, pollMs = 250, read = readLock, alive = isLockHolderAlive }: any = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const holder = read(dir);
    if (!holder || !alive(holder)) return true;
    if (Date.now() >= deadline) return false;
    await wait(pollMs);
  }
}
