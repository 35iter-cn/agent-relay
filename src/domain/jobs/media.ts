import { createHash } from "node:crypto";
import type { MediaFile } from "../../ports/job.ts";

export function mediaHash(files: MediaFile[]): string {
  const text = files.map((file) => `${file.path}:${file.size}:${file.mtimeMs}`).join("|");
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}