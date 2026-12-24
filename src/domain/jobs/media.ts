import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { mimeForExt } from "../../infra/shared/mime.ts";
import type { MediaFile } from "../../ports/job.ts";

export const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
const LINE = /^!\[([^\]]*)\]\(([^)\s]+)\)$/;
const REMOTE = /^https?:\/\//;

export function extractMedia(answer: unknown, { maxBytes = MAX_MEDIA_BYTES }: { maxBytes?: number } = {}) {
  const source = String(answer ?? "");
  const files: MediaFile[] = [];
  const invalid: string[] = [];
  const kept: string[] = [];
  let stripped = 0;
  let linked = 0;
  for (const line of source.split("\n")) {
    const match = line.trim().match(LINE);
    if (!match) {
      kept.push(line);
      continue;
    }
    const [, alt, ref] = match;
    if (REMOTE.test(ref)) {
      kept.push(`[${alt || ref}](${ref})`);
      linked += 1;
      continue;
    }
    stripped += 1;
    const file = acceptMedia(ref, maxBytes);
    if (file) files.push(file);
    else invalid.push(ref);
  }
  if (!stripped && !linked) return { text: source, files: [], invalid: [] };
  const notes: string[] = [];
  if (invalid.length) notes.push(`(${invalid.length} attachment references could not be read; not sent)`);
  const text = [...kept, ...notes].join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { text, files, invalid };
}

export function mediaHash(files: MediaFile[]): string {
  const text = files.map((file) => `${file.path}:${file.size}:${file.mtimeMs}`).join("|");
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function acceptMedia(ref: string, maxBytes: number): MediaFile | null {
  if (!isAbsolute(ref)) return null;
  const mime = mimeForExt(ref.split(".").pop());
  if (!mime) return null;
  try {
    const stat = statSync(ref);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return { path: ref, name: basename(ref), mime, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}