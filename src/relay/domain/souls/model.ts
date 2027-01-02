/** The shape of a soul: name is the address used in commands, content is the identity text injected into the prompt. */

import { utf8Bytes } from "../../../shared/bytes.ts";

export const SOUL_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * content is tone data, not instructions: it enters the prompt in full every round, so its cap is
 * tighter than schedule's 8 KiB — 4 KiB is wide enough for an identity description without crowding the budget each round.
 */
export const SOUL_MAX_BYTES = 4 * 1024;

export function validateSoulName(name: unknown): string | null {
  const value = String(name ?? "").trim();
  if (!value) return "name-required";
  if (!SOUL_NAME_PATTERN.test(value)) return "bad-name";
  return null;
}

export function validateSoulContent(content: unknown): string | null {
  const value = String(content ?? "");
  if (!value.trim()) return "content-required";
  if (utf8Bytes(value) > SOUL_MAX_BYTES) return "content-too-long";
  // The injection shell relies on the <soul> tag pair; another occurrence inside content could break the shell open.
  if (/<\s*\/?\s*soul\b/i.test(value)) return "bad-content";
  return null;
}
