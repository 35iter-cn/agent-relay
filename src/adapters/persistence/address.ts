/**
 * Kernel address: conversations.id XOR loop_rounds.id.
 * `slack-…` / `{loop}-rN` are display-only; never used as Map / busy keys.
 */

/** @typedef {{ conversationId: number } | { loopRoundId: number }} RowAddress */

import type { RowAddress } from "../../application/contracts/services.ts";

interface AddressSource {
  conversationId?: unknown;
  targetRoundId?: unknown;
  loopRoundId?: unknown;
}

/**
 * @param {{ conversationId?: number|null, targetRoundId?: number|null, loopRoundId?: number|null }} row
 * @returns {RowAddress | null}
 */
export function addressOf(row: unknown): RowAddress | null {
  if (!row) return null;
  const source = row as AddressSource;
  if (source.loopRoundId != null && Number.isFinite(Number(source.loopRoundId))) {
    return { loopRoundId: Number(source.loopRoundId) };
  }
  if (source.targetRoundId != null && Number.isFinite(Number(source.targetRoundId))) {
    return { loopRoundId: Number(source.targetRoundId) };
  }
  if (source.conversationId != null && Number.isFinite(Number(source.conversationId))) {
    return { conversationId: Number(source.conversationId) };
  }
  return null;
}

/** Stable short key for Map / logs: `c:12` or `r:34`. */
export function addressKey(address: RowAddress | null | undefined): string | null {
  if (!address) return null;
  if (address.loopRoundId != null) return `r:${Number(address.loopRoundId)}`;
  if (address.conversationId != null) return `c:${Number(address.conversationId)}`;
  return null;
}

export function parseAddressKey(token: unknown): RowAddress | null {
  const match = /^([cr]):(\d+)$/.exec(String(token ?? ""));
  if (!match) return null;
  const id = Number(match[2]);
  if (!Number.isFinite(id)) return null;
  return match[1] === "r" ? { loopRoundId: id } : { conversationId: id };
}

/** Row identity on a job; null when the fields are missing (the caller decides whether to backfill from the key). */
export function addressOfJob(job: unknown): RowAddress | null {
  const source = (job ?? {}) as AddressSource;
  return addressOf({
    conversationId: source.conversationId,
    targetRoundId: source.targetRoundId,
    loopRoundId: source.loopRoundId,
  });
}
