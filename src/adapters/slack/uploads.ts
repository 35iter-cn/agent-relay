import { readdirSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { zoneFormatter } from "../../domain/shared/time.ts";

export const MAX_ATTACHMENTS = 4;
export const MAX_BYTES = 20 * 1024 * 1024;
export const UPLOAD_TTL_MS = 7 * 86_400_000;

const EXT_BY_TYPE: Record<string, string | undefined> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
};
const CLOCK_INTS: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
};

export const uploadClock = () => zoneFormatter("en-CA", CLOCK_INTS);

export function uploadDirFor(
  configDir: string,
  channel: string,
  date: Date = new Date(),
  format: Intl.DateTimeFormat = uploadClock(),
): string {
  const day = format.format(date).slice(0, 10).replaceAll("-", "");
  return join(configDir, "uploads", channel, day);
}

export function pruneUploads(
  root: string,
  ttl: number = UPLOAD_TTL_MS,
  now: number = Date.now(),
): void {
  const cutoff = now - ttl;
  const walk = (dir: string): void => {
    let entries: import("node:fs").Dirent[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      try {
        if (statSync(full).mtimeMs < cutoff) unlinkSync(full);
      } catch {}
    }
    try {
      if (!readdirSync(dir).length) rmdirSync(dir);
    } catch {}
  };
  walk(root);
}

export function extFor(mime: string, name: string | null = null): string {
  const mapped =
    EXT_BY_TYPE[
      String(mime ?? "")
        .split(";")[0]
        .trim()
    ];
  if (mapped) return mapped;
  const suffix = String(name ?? "").includes(".")
    ? String(name).split(".").pop()!.toLowerCase()
    : "";
  return /^[a-z0-9]{1,8}$/.test(suffix) ? suffix : "bin";
}
