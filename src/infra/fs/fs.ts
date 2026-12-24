import { chmodSync, mkdirSync, statSync } from "node:fs";

export function ensurePrivateDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {}
  return dir;
}

export function fileMtimeMs(file: string): number {
  return statSync(file).mtimeMs;
}
