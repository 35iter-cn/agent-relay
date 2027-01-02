import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { PLATFORM } from "../../../infra/config/types.ts";
import { readProcStartTicks } from "../../../shared/proc.ts";
import { errorCode } from "../../../shared/errors.ts";

export interface LockInfo {
  pid: number;
  startTicks: string | null;
}

export interface InstanceLock {
  file: string;
  pid: number;
  release: () => void;
}

type Probe = (target: number) => unknown;

export function lockFileFor(dir: string): string {
  return join(dir, `serve-${PLATFORM}.pid`);
}

export function isProcessAlive(
  pid: unknown,
  probe: Probe = (target) => process.kill(target, 0),
): boolean {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try {
    probe(value);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

export function parseLock(text: unknown): LockInfo | null {
  const [pidPart, ticksPart] = String(text ?? "")
    .trim()
    .split(/\s+/);
  const pid = Number(pidPart);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return { pid, startTicks: ticksPart || null };
}

export interface HolderCheckDeps {
  probe?: Probe;
  readStartTicks?: (pid: number) => string | null;
}

export function isLockHolderAlive(
  holder: LockInfo | null | undefined,
  {
    probe = (target) => process.kill(target, 0),
    readStartTicks = readProcStartTicks,
  }: HolderCheckDeps = {},
): boolean {
  if (!holder?.pid || !isProcessAlive(holder.pid, probe)) return false;
  if (holder.startTicks == null) return true;
  const ticks = readStartTicks(holder.pid);
  if (ticks == null) return isProcessAlive(holder.pid, probe);
  return String(ticks) === String(holder.startTicks);
}

export interface AcquireLockOptions {
  dir: string;
  pid?: number;
  alive?: (holder: LockInfo | null | undefined) => boolean;
  read?: (file: string, encoding: "utf8") => string;
  remove?: (file: string) => void;
  open?: (file: string, flags: string, mode?: number) => number;
  write?: (fd: number, data: string) => void;
  close?: (fd: number) => void;
  readStartTicks?: (pid: unknown) => string | null;
}

export function acquireInstanceLock({
  dir,
  pid = process.pid,
  alive = isLockHolderAlive,
  read = readFileSync,
  remove = unlinkSync,
  open = openSync,
  write = writeFileSync,
  close = closeSync,
  readStartTicks = readProcStartTicks,
}: AcquireLockOptions): InstanceLock | null {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = lockFileFor(dir);
  const own = { pid, startTicks: readStartTicks(pid) };
  const text = own.startTicks == null ? `${pid}\n` : `${pid} ${own.startTicks}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = open(file, "wx", 0o600);
      write(fd, text);
      close(fd);
      return {
        file,
        pid,
        release: () => {
          try {
            remove(file);
          } catch {}
        },
      };
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      const holder = parseLock(read(file, "utf8"));
      if (holder && holder.pid === pid) {
        if (holder.startTicks !== own.startTicks) writeFileSync(file, text);
        return {
          file,
          pid,
          release: () => {
            try {
              remove(file);
            } catch {}
          },
        };
      }
      if (holder && alive(holder)) return null;
      try {
        remove(file);
      } catch {}
    }
  }
  return null;
}

/** The pid and start time the lock names, or null when there is no lock to read. */
export function readLock(dir: string): LockInfo | null {
  try {
    return parseLock(readFileSync(lockFileFor(dir), "utf8"));
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise<unknown>((resolve) => setTimeout(resolve, ms));

export interface WaitLockDeps {
  sleep?: (ms: number) => Promise<unknown>;
  pollMs?: number;
  read?: (dir: string) => LockInfo | null;
  alive?: (holder: LockInfo | null | undefined) => boolean;
}

/** The first live pid the lock names within the timeout, or null. */
export async function waitForLock(
  dir: string,
  timeoutMs: number,
  {
    sleep: wait = sleep,
    pollMs = 250,
    read = readLock,
    alive = isLockHolderAlive,
  }: WaitLockDeps = {},
): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const holder = read(dir);
    if (holder && alive(holder)) return holder.pid;
    if (Date.now() >= deadline) return null;
    await wait(pollMs);
  }
}

/** True once the lock names nobody, within the timeout. */
export async function waitLockGone(
  dir: string,
  timeoutMs: number,
  {
    sleep: wait = sleep,
    pollMs = 250,
    read = readLock,
    alive = isLockHolderAlive,
  }: WaitLockDeps = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const holder = read(dir);
    if (!holder || !alive(holder)) return true;
    if (Date.now() >= deadline) return false;
    await wait(pollMs);
  }
}
