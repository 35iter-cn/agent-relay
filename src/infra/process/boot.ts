import { readFileSync } from "node:fs";

export const BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id";

export function readBootId(path: string = BOOT_ID_PATH): string | null {
  try {
    return readFileSync(path, "utf8").trim() || null;
  } catch {
    return null;
  }
}
