import { readdirSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { zoneFormatter } from "../../shared/time.mjs";

export const MAX_ATTACHMENTS = 4;
export const MAX_BYTES = 20 * 1024 * 1024;
export const UPLOAD_TTL_MS = 7 * 86_400_000;

const EXT_BY_TYPE = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp" };
const TYPE_BY_EXT = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };
const CLOCK_INTS = { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" };

export const uploadClock = () => zoneFormatter("en-CA", CLOCK_INTS);

export function uploadDirFor(configDir, channel, date = new Date(), format = uploadClock()) {
  const day = format.format(date).slice(0, 10).replaceAll("-", "");
  return join(configDir, "uploads", channel, day);
}

export function pruneUploads(root, ttl = UPLOAD_TTL_MS, now = Date.now()) {
  const cutoff = now - ttl;
  const walk = (dir) => {
    let entries = [];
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

export function mimeForExt(ext) {
  return TYPE_BY_EXT[String(ext ?? "").toLowerCase()] ?? null;
}

export function extFor(mime, name = null) {
  const mapped = EXT_BY_TYPE[String(mime ?? "").split(";")[0].trim()];
  if (mapped) return mapped;
  const suffix = String(name ?? "").includes(".") ? String(name).split(".").pop().toLowerCase() : "";
  return /^[a-z0-9]{1,8}$/.test(suffix) ? suffix : "bin";
}
