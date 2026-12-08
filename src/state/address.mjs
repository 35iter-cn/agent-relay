/**
 * 内核地址：conversations.id XOR loop_rounds.id。
 * `slack-…` / `{loop}-rN` 只做展示，不当 Map / busy 键。
 */

/** @typedef {{ conversationId: number } | { loopRoundId: number }} RowAddress */

/**
 * @param {{ conversationId?: number|null, targetRoundId?: number|null, loopRoundId?: number|null }} row
 * @returns {RowAddress | null}
 */
export function addressOf(row) {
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

/** Map / 日志用的稳定短键：`c:12` 或 `r:34`。 */
export function addressKey(address) {
  if (!address) return null;
  if (address.loopRoundId != null) return `r:${Number(address.loopRoundId)}`;
  if (address.conversationId != null) return `c:${Number(address.conversationId)}`;
  return null;
}

export function parseAddressKey(token) {
  const match = /^([cr]):(\d+)$/.exec(String(token ?? ""));
  if (!match) return null;
  const id = Number(match[2]);
  if (!Number.isFinite(id)) return null;
  return match[1] === "r" ? { loopRoundId: id } : { conversationId: id };
}

/** job 上的行身份；缺字段时返回 null（调用方再决定要不要从 key 回填）。 */
export function addressOfJob(job) {
  return addressOf({
    conversationId: job?.conversationId,
    targetRoundId: job?.targetRoundId,
    loopRoundId: job?.loopRoundId,
  });
}
