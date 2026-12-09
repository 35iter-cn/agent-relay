/**
 * 运行时对库的具名查询。core 里每一处 `state.convs[key]` / `state.jobs[id]` 最后都落到这里，
 * 没有一个函数返回「整份状态」：返回的永远是一行，调用方拿到的就是表的形状。
 */

const FINISHED = `('done','failed','cancelled','interrupted')`;

/** 一个会话同时只能有一轮在跑；重试与已作答也算占着它。 */
export function conversationBusy(db, conversationId) {
  return Boolean(db.query("SELECT 1 FROM jobs WHERE conversation_id = ? AND status IN ('running','retrying','answered') LIMIT 1").get(Number(conversationId)));
}

/**
 * 一轮 loop 同时只能有一个未终态 job：round.job_id 指向的那条，
 * 或任何 `target_loop_round_id` 指着这轮的 follow-up。
 */
export function roundBusy(db, loopRoundId) {
  const id = Number(loopRoundId);
  if (!Number.isFinite(id)) return false;
  const viaRound = db
    .query(`SELECT 1 FROM loop_rounds r JOIN jobs j ON j.id = r.job_id
             WHERE r.id = ? AND j.status IN ('running','retrying','answered') LIMIT 1`)
    .get(id);
  if (viaRound) return true;
  return Boolean(
    db
      .query("SELECT 1 FROM jobs WHERE target_loop_round_id = ? AND status IN ('running','retrying','answered') LIMIT 1")
      .get(id),
  );
}

/** 有行地址就按行判忙；否则 false（调用方再回退展示 key）。 */
export function addressBusy(db, address) {
  if (!db || !address) return false;
  if (address.loopRoundId != null) return roundBusy(db, address.loopRoundId);
  if (address.conversationId != null) return conversationBusy(db, address.conversationId);
  return false;
}

/**
 * 会话上一轮结束的时刻（ms）：已终态那几行里最新的 updated_at。
 *
 * 当前这一轮不算——它刚建出来，updated_at 就是现在，算进去时钟永远不会到点。
 * 没有已终态的轮次回答 null：那时也没有会话可续，调用方不该凭一个空库里没有的行去重载。
 */
export function lastTurnEndedAt(db, conversationId, { excludeJobId = null } = {}) {
  const row = db
    .query(`SELECT max(updated_at) AS at FROM jobs
             WHERE conversation_id = ? AND status IN ${FINISHED} AND id <> ?`)
    .get(Number(conversationId), Number(excludeJobId ?? 0));
  const at = Number(row?.at);
  return Number.isFinite(at) && at > 0 ? at : null;
}

export function conversationFor(db, threadTs, botId) {
  return db
    .query("SELECT * FROM conversations WHERE thread_id = (SELECT id FROM threads WHERE thread_ts = ?) AND bot_id = ?")
    .get(String(threadTs ?? ""), String(botId ?? "")) ?? null;
}

export function conversationById(db, id) {
  return db.query("SELECT * FROM conversations WHERE id = ?").get(Number(id)) ?? null;
}

export function threadFor(db, key) {
  return db.query("SELECT * FROM threads WHERE id = ?").get(Number(key)) ?? null;
}

export function roundFor(db, loopId, round) {
  return db.query("SELECT * FROM loop_rounds WHERE loop_id = ? AND round = ?").get(String(loopId ?? ""), Number(round)) ?? null;
}

export function roundById(db, id) {
  return db.query("SELECT * FROM loop_rounds WHERE id = ?").get(Number(id)) ?? null;
}

export function jobById(db, id) {
  return db.query("SELECT * FROM jobs WHERE id = ?").get(Number(id)) ?? null;
}

/** `<loopId>-r<N>` → `(loopId, N)`；不是轮次 key 就返回 null。 */
export function parseRoundKey(key) {
  const match = /^(.+)-r(\d+)$/.exec(String(key ?? ""));
  return match ? { loopId: match[1], round: Number(match[2]) } : null;
}

/**
 * 上一轮还没跑完的那条 job。round 行比 job 活得久，所以不能只问行在不在：
 * job_id 为空（job 已被清理）或 job 已终态，都算没有在跑的一轮。
 */
export function openRoundJob(db, lastRunId) {
  const parsed = parseRoundKey(lastRunId);
  if (!parsed) return null;
  return db
    .query(`SELECT j.* FROM loop_rounds r JOIN jobs j ON j.id = r.job_id
             WHERE r.loop_id = ? AND r.round = ? AND j.status NOT IN ${FINISHED}`)
    .get(parsed.loopId, parsed.round) ?? null;
}

/** 排程名字在保留期内唯一；job 被清理后名字才释放。 */
export function nameTaken(db, name) {
  return Boolean(db.query("SELECT 1 FROM jobs WHERE name = ? LIMIT 1").get(String(name ?? "")));
}

/**
 * 队列顺序就是**最近一次入队**：到期从 scheduled 推进 queued 时写 updated_at，
 * `deferJob` 重排时也重写它并推到队尾。按 created_at 排会把重试插到新消息前面。
 */
export function queuedJobs(db, nowMs = Date.now()) {
  return db
    .query("SELECT * FROM jobs WHERE status = 'queued' AND (retry_at IS NULL OR retry_at <= ?) ORDER BY updated_at, id")
    .all(Number(nowMs));
}

/** `slack-<ts>-<bot>` → 那个会话的行 id；不是会话 key 就返回 null。 */
export function conversationIdForKey(db, key) {
  const match = /^slack-(\d+)-([a-z][a-z0-9-]*)$/.exec(String(key ?? ""));
  if (!match) return null;
  const threadTs = `${match[1].slice(0, 10)}.${match[1].slice(10)}`;
  const row = db
    .query("SELECT c.id FROM conversations c JOIN threads t ON t.id = c.thread_id WHERE t.thread_ts = ? AND c.bot_id = ?")
    .get(threadTs, match[2]);
  return row?.id ?? null;
}
