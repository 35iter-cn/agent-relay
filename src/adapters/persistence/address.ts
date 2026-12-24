/**
 * Kernel address: conversations.id XOR loop_rounds.id.
 * `slack-…` / `{loop}-rN` are display-only; never used as Map / busy keys.
 */

/** @typedef {{ conversationId: number } | { loopRoundId: number }} RowAddress */

type RowAddress = { conversationId?: number; loopRoundId?: number };

/**
 * @param {{ conversationId?: number|null, targetRoundId?: number|null, loopRoundId?: number|null }} row
 * @returns {RowAddress | null}
 */
export function addressOf(row: any): RowAddress | null {
  if (!row) return null;
  if (row.loopRoundId != null && Number.isFinite(Number(row.loopRoundId))) {
    return { loopRoundId: Number(row.loopRoundId) };
  }
  if (row.targetRoundId != null && Number.isFinite(Number(row.targetRoundId))) {
    return { loopRoundId: Number(row.targetRoundId) };
  }
  if (row.conversationId != null && Number.isFinite(Number(row.conversationId))) {
    return { conversationId: Number(row.conversationId) };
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
export function addressOfJob(job: any): RowAddress | null {
  return addressOf({
    conversationId: job?.conversationId,
    targetRoundId: job?.targetRoundId,
    loopRoundId: job?.loopRoundId,
  });
}
