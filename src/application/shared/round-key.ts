import type { ParsedRoundKey } from "../contracts/types.ts";

export function parseRoundKey(key: unknown): ParsedRoundKey | null {
  const match = /^(.+)-r(\d+)$/.exec(String(key ?? ""));
  return match ? { loopId: match[1], round: Number(match[2]) } : null;
}
