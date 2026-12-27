import type { Loop } from "./types.ts";
import { utf8Bytes } from "../shared/bytes.ts";

export const MAX_OUTPUT_BYTES = 32 * 1024;

export function roundKeyFor(loopId: unknown, round: number): string {
  return `${loopId}-r${round}`;
}

export function roundTitle(loop: Pick<Loop, "id" | "title">, round: number): string {
  const name = String(loop?.title ?? "").trim() || loop.id;
  return `${name} · round ${round}`;
}

export function truncateOutput(text: unknown, limit: number = MAX_OUTPUT_BYTES): string {
  const value = String(text ?? "");
  if (utf8Bytes(value) <= limit) return value;
  let length = value.length;
  while (length > 0 && utf8Bytes(value.slice(0, length)) > limit) {
    length = Math.floor(length * 0.9);
  }
  return value.slice(0, length);
}
