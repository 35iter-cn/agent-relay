import { sha256Hex } from "../shared/sha256.ts";
import type { MediaFile } from "./types.ts";

export function mediaHash(files: MediaFile[]): string {
  const text = files.map((file) => `${file.path}:${file.size}:${file.mtimeMs}`).join("|");
  return sha256Hex(text).slice(0, 16);
}
