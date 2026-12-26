import { readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export function pruneOldFiles(
  dir: string,
  retentionMs: number,
  nowMs: number = Date.now(),
): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    const path = join(dir, name);
    try {
      if (nowMs - statSync(path).mtimeMs > retentionMs) {
        unlinkSync(path);
        removed.push(name);
      }
    } catch {}
  }
  return removed;
}
