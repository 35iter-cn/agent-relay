/**
 * Named queries against the db at runtime. Every `state.convs[key]` / `state.jobs[id]` in core
 * lands here; no function returns "the whole state" — always one row, and the caller gets the table's shape.
 */

import type { PendingSteer } from "../../application/contracts/runtime.ts";
import type { ConversationRow, RowAddress, RoundRow } from "../../application/contracts/types.ts";
import type { DbRow, SqliteDb, SqlValue } from "../../storage.ts";
import { parseRoundKey } from "../../application/shared/round-key.ts";
export { parseRoundKey };

const FINISHED = `('done','failed','cancelled','interrupted')`;
const textOrNull = (value: SqlValue | undefined): string | null =>
  value == null ? null : String(value);
const num = (value: SqlValue | undefined): number => Number(value ?? 0);

/**
 * A conversation can only have one round running at a time; retrying and answered also count as holding it.
 *
 * `excludeJobId` is for callers where the row itself is asking (e.g. a delivery retry): if it is not
 * excluded, it counts itself as somebody else and the retry never gets its turn.
 */
export function conversationBusy(
  db: SqliteDb,
  conversationId: unknown,
  { excludeJobId = null }: { excludeJobId?: unknown } = {},
): boolean {
  return Boolean(
    db
      .query(
        "SELECT 1 FROM jobs WHERE conversation_id = ? AND status IN ('running','retrying','answered') AND id <> ? LIMIT 1",
      )
      .get(Number(conversationId), rowIdOf(excludeJobId)),
  );
}

/** `job-7` / `7` / null → 7 / 7 / 0; NaN always becomes 0, never SQL NULL. */
function rowIdOf(value: unknown): number {
  const n = Number(String(value ?? "").replace(/^job-/, ""));
  return Number.isFinite(n) ? n : 0;
}

/**
 * A loop round can only have one non-terminal job at a time: the one round.job_id points at,
 * or another follow-up whose `target_loop_round_id` points at this round.
 */
export function roundBusy(
  db: SqliteDb,
  loopRoundId: unknown,
  { excludeJobId = null }: { excludeJobId?: unknown } = {},
): boolean {
  const id = Number(loopRoundId);
  if (!Number.isFinite(id)) return false;
  const skip = rowIdOf(excludeJobId);
  const viaRound = db
    .query(`SELECT 1 FROM loop_rounds r JOIN jobs j ON j.id = r.job_id
             WHERE r.id = ? AND j.status IN ('running','retrying','answered') AND j.id <> ? LIMIT 1`)
    .get(id, skip);
  if (viaRound) return true;
  return Boolean(
    db
      .query(
        "SELECT 1 FROM jobs WHERE target_loop_round_id = ? AND status IN ('running','retrying','answered') AND id <> ? LIMIT 1",
      )
      .get(id, skip),
  );
}

/** Busy is decided by row when there is a row address; otherwise false (the caller falls back to the display key). */
export function addressBusy(
  db: unknown,
  address: RowAddress | null | undefined,
  options: { excludeJobId?: unknown } = {},
): boolean {
  if (!db || !address) return false;
  const sqlite = db as SqliteDb;
  if (address.loopRoundId != null) return roundBusy(sqlite, address.loopRoundId, options);
  if (address.conversationId != null)
    return conversationBusy(sqlite, address.conversationId, options);
  return false;
}

/**
 * Interrupts received in a round but not yet consumed by it. Asks the db, not memory: after a
 * daemon restart memory is a projection of the db, so redelivery and logs follow the rows.
 */
export function pendingSteers(db: SqliteDb, jobId: unknown): PendingSteer[] {
  return db
    .query("SELECT * FROM job_steers WHERE job_id = ? AND consumed = 0 ORDER BY seq")
    .all(rowIdOf(jobId))
    .map((row) => ({
      seq: num(row.seq),
      ts: typeof row.ts === "number" ? row.ts : String(row.ts ?? ""),
      messageId: textOrNull(row.message_id),
      at: Number(row.at) > 0 ? new Date(Number(row.at)).toISOString() : null,
      text: String(row.text ?? ""),
      chars: num(row.chars),
      disposition: String(row.disposition ?? ""),
      consumed: Boolean(row.consumed),
      kind: row.kind == null ? null : String(row.kind),
    }));
}

/**
 * When the conversation's previous round ended (ms): the newest updated_at among terminal rows.
 *
 * The current round doesn't count — it was just created and its updated_at is now; counting it
 * would keep the clock from ever coming due. Null when nothing is terminal: nothing to resume,
 * and the caller must not reload off a row missing from the db.
 */
export function lastTurnEndedAt(
  db: SqliteDb,
  conversationId: unknown,
  { excludeJobId = null }: { excludeJobId?: unknown } = {},
): number | null {
  const row = db
    .query(`SELECT max(updated_at) AS at FROM jobs
             WHERE conversation_id = ? AND status IN ${FINISHED} AND id <> ?`)
    .get(Number(conversationId), Number(excludeJobId ?? 0));
  const at = Number(row?.at);
  return Number.isFinite(at) && at > 0 ? at : null;
}

export function conversationFor(
  db: SqliteDb,
  threadTs: unknown,
  botId: unknown,
): ConversationRow | null {
  const row = db
    .query(
      "SELECT * FROM conversations WHERE thread_id = (SELECT id FROM threads WHERE thread_ts = ?) AND bot_id = ?",
    )
    .get(String(threadTs ?? ""), String(botId ?? ""));
  return (row as unknown as ConversationRow | null) ?? null;
}

export function conversationById(db: SqliteDb, id: unknown): ConversationRow | null {
  const row = db.query("SELECT * FROM conversations WHERE id = ?").get(Number(id));
  return (row as unknown as ConversationRow | null) ?? null;
}

export function roundFor(db: SqliteDb, loopId: unknown, round: unknown): RoundRow | null {
  const row = db
    .query("SELECT * FROM loop_rounds WHERE loop_id = ? AND round = ?")
    .get(String(loopId ?? ""), Number(round));
  return (row as unknown as RoundRow | null) ?? null;
}

export function roundById(db: SqliteDb, id: unknown): RoundRow | null {
  const row = db.query("SELECT * FROM loop_rounds WHERE id = ?").get(Number(id));
  return (row as unknown as RoundRow | null) ?? null;
}

export function jobById(db: SqliteDb, id: unknown): DbRow | null {
  return db.query("SELECT * FROM jobs WHERE id = ?").get(Number(id)) ?? null;
}

/** `<loopId>-r<N>` → `(loopId, N)`; null when it is not a round key. */
/**
 * The previous round's job that hasn't finished. Round rows outlive jobs, so the row's presence
 * proves nothing: an empty job_id (job cleaned up) or a terminal job both mean no round is running.
 */
export function openRoundJob(db: SqliteDb, lastRunId: unknown): DbRow | null {
  const parsed = parseRoundKey(lastRunId);
  if (!parsed) return null;
  return (
    db
      .query(`SELECT j.* FROM loop_rounds r JOIN jobs j ON j.id = r.job_id
             WHERE r.loop_id = ? AND r.round = ? AND j.status NOT IN ${FINISHED}`)
      .get(parsed.loopId, parsed.round) ?? null
  );
}

/** Schedule names are unique within the retention window; a name is only released once the job is cleaned up. */
export function nameTaken(db: SqliteDb, name: unknown): boolean {
  return Boolean(db.query("SELECT 1 FROM jobs WHERE name = ? LIMIT 1").get(String(name ?? "")));
}

/**
 * Queue order is **the most recent enqueue**: updated_at is written when a due job is promoted
 * from scheduled to queued, and `deferJob` rewrites it to push the job to the back. Sorting by
 * created_at would let retries jump ahead of new messages.
 */
export function queuedJobs(db: SqliteDb, nowMs: number = Date.now()): DbRow[] {
  return db
    .query(
      "SELECT * FROM jobs WHERE status = 'queued' AND (retry_at IS NULL OR retry_at <= ?) ORDER BY updated_at, id",
    )
    .all(Number(nowMs));
}

/** `slack-<ts>-<bot>` or another non-round key → that conversation's row id; null when there is none. */
export function conversationIdForKey(db: SqliteDb, key: unknown): number | null {
  const text = String(key ?? "");
  if (!text || /^(.+)-r(\d+)$/.test(text)) return null;
  const match = /^slack-(\d+)-([a-z][a-z0-9-]*)$/.exec(text);
  if (match) {
    const threadTs = `${match[1].slice(0, 10)}.${match[1].slice(10)}`;
    const row = db
      .query(
        "SELECT c.id FROM conversations c JOIN threads t ON t.id = c.thread_id WHERE t.thread_ts = ? AND c.bot_id = ?",
      )
      .get(threadTs, match[2]);
    return row?.id == null ? null : Number(row.id);
  }
  const row = db
    .query(
      "SELECT c.id FROM conversations c JOIN threads t ON t.id = c.thread_id WHERE t.thread_ts = ? ORDER BY c.id LIMIT 1",
    )
    .get(text);
  return row?.id == null ? null : Number(row.id);
}

export function threadTsForConversation(db: SqliteDb, threadId: unknown): string | null {
  return textOrNull(
    db.query("SELECT thread_ts FROM threads WHERE id = ?").get(Number(threadId))?.thread_ts,
  );
}

export function latestJobSender(
  db: SqliteDb,
  conversationId: unknown,
): { author_type?: string | null; bot_id?: string | null } | null {
  const row = db
    .query(`SELECT author_type, bot_id FROM jobs
             WHERE conversation_id = ? AND status IN ('running','retrying','answered')
             ORDER BY id DESC LIMIT 1`)
    .get(Number(conversationId));
  if (!row) return null;
  return { author_type: textOrNull(row.author_type), bot_id: textOrNull(row.bot_id) };
}

export function agentSessionIdForConversation(
  db: SqliteDb,
  conversationId: unknown,
): string | null {
  const row = db
    .query(`SELECT agent_session_id FROM jobs
             WHERE conversation_id = ? AND agent_session_id IS NOT NULL
             ORDER BY id DESC LIMIT 1`)
    .get(Number(conversationId));
  const value = row?.agent_session_id;
  return value == null ? null : String(value);
}

/** The same derivation by job key — loop/scheduled jobs carry no conversation_id; the key is the round's stable identity. */
export function latestAgentSessionIdForKey(db: SqliteDb, key: unknown): string | null {
  const row = db
    .query(`SELECT agent_session_id FROM jobs
             WHERE key = ? AND agent_session_id IS NOT NULL
             ORDER BY id DESC LIMIT 1`)
    .get(String(key ?? ""));
  const value = row?.agent_session_id;
  return value == null ? null : String(value);
}

export interface HarnessSessionIdentity {
  conversationId: number | null;
  loopRoundId: number | null;
  channel: string | null;
  thread: string | null;
  botId: string | null;
  ambiguous?: boolean;
}

/** Resolve the turn identity for a harness session id recorded on jobs.agent_session_id. */
export function identityForHarnessSession(
  db: SqliteDb,
  sessionId: unknown,
): HarnessSessionIdentity | null {
  const sid = String(sessionId ?? "").trim();
  if (!sid) return null;
  const rows = db
    .query(
      `SELECT j.conversation_id, j.target_loop_round_id, j.kind, j.channel, j.thread,
              j.reply_to, j.bot_id, lr.id AS loop_round_id, lr.thread_id AS loop_thread_id,
              c.bot_id AS conversation_bot_id, t.thread_ts, t.channel AS thread_channel,
              lp.bot_id AS loop_bot_id
       FROM jobs j
       LEFT JOIN conversations c ON c.id = j.conversation_id
       LEFT JOIN threads t ON t.id = c.thread_id
       LEFT JOIN loop_rounds lr ON lr.job_id = j.id OR lr.id = j.target_loop_round_id
       LEFT JOIN loops lp ON lp.id = lr.loop_id
       WHERE j.agent_session_id = ?
       ORDER BY j.id DESC`,
    )
    .all(sid);
  if (!rows.length) return null;
  const targets = new Map<string, HarnessSessionIdentity>();
  for (const row of rows) {
    const conversationId = row.conversation_id == null ? null : Number(row.conversation_id);
    const loopRoundId =
      row.target_loop_round_id != null
        ? Number(row.target_loop_round_id)
        : row.loop_round_id != null
          ? Number(row.loop_round_id)
          : row.kind === "loop"
            ? 0
            : null;
    const loopId = loopRoundId === 0 ? null : loopRoundId;
    const validConversation =
      conversationId != null && Number.isFinite(conversationId) && conversationId > 0
        ? conversationId
        : null;
    const validLoop =
      loopId != null && Number.isFinite(loopId) && loopId > 0 ? Number(loopId) : null;
    if (validConversation == null && validLoop == null) continue;
    const target = `${validConversation ?? "-"}|${validLoop ?? "-"}`;
    if (targets.has(target)) continue;
    const channel = textOrNull(row.channel) ?? textOrNull(row.thread_channel) ?? null;
    const thread =
      textOrNull(row.thread) ?? textOrNull(row.reply_to) ?? textOrNull(row.thread_ts) ?? null;
    const botId =
      textOrNull(row.bot_id) ??
      textOrNull(row.conversation_bot_id) ??
      textOrNull(row.loop_bot_id) ??
      null;
    targets.set(target, {
      conversationId: validConversation,
      loopRoundId: validLoop,
      channel,
      thread,
      botId,
    });
  }
  if (!targets.size) return null;
  if (targets.size > 1) {
    return {
      conversationId: null,
      loopRoundId: null,
      channel: null,
      thread: null,
      botId: null,
      ambiguous: true,
    };
  }
  return targets.values().next().value ?? null;
}
