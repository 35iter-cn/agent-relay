import { ensureThread } from "./write-threads.ts";
import type { SqliteDb } from "../../storage.ts";
import type { LoopRecord } from "../../application/contracts/runtime.ts";

export function setRoundAgentSession(db: SqliteDb, roundId: unknown, sessionId: unknown): boolean {
  const id = Number(roundId);
  const value = sessionId == null ? null : String(sessionId);
  const result = db
    .query("UPDATE loop_rounds SET agent_session_id = ? WHERE id = ?")
    .run(value, id);
  return result.changes === 1;
}

/** The conversation's 30-day clock: only moves forward, never back. */

export function rememberRound(
  db: SqliteDb,
  {
    loopId,
    round,
    jobId = null,
    sessionId = null,
    startedAt = Date.now(),
    trigger = null,
    lateMs = null,
  }: {
    loopId?: unknown;
    round?: unknown;
    jobId?: unknown;
    sessionId?: unknown;
    startedAt?: number;
    trigger?: string | null;
    lateMs?: number | null;
  } = {},
): number {
  const id = jobId == null ? null : Number(String(jobId).replace(/^job-/, ""));
  const held = db
    .query("SELECT id FROM loop_rounds WHERE loop_id = ? AND round = ?")
    .get(String(loopId), Number(round));
  if (held) {
    if (id != null)
      db.query("UPDATE loop_rounds SET job_id = ? WHERE id = ?").run(id, Number(held.id));
    db.query(
      "UPDATE loop_rounds SET trigger = COALESCE(?, trigger), late_ms = COALESCE(?, late_ms) WHERE id = ?",
    ).run(trigger, lateMs, Number(held.id));
    return Number(held.id);
  }
  return Number(
    db
      .query(
        "INSERT INTO loop_rounds (job_id,loop_id,round,agent_session_id,started_at,trigger,late_ms) VALUES (?,?,?,?,?,?,?)",
      )
      .run(
        id,
        String(loopId),
        Number(round),
        sessionId == null ? null : String(sessionId),
        Number(startedAt),
        trigger,
        lateMs,
      ).lastInsertRowid,
  );
}

/** The loop definition must have a row before rounds can reference it. Only fills the minimum required columns; existing values are not overwritten. */

export function ensureLoop(db: SqliteDb, loop: LoopRecord, at: number = Date.now()): string {
  const id = String(loop.id ?? "");
  if (!id) throw new Error("ensureLoop needs an id");
  const held = db.query("SELECT id FROM loops WHERE id = ?").get(id);
  if (held) return id;
  db.query(
    "INSERT INTO loops (id,title,cron,state,bot_id,prompt,prompt_file,prompt_inline,created_at,last_round,fail_streak) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  ).run(
    id,
    loop.title ?? null,
    String(loop.cron ?? ""),
    String(loop.state ?? "armed"),
    loop.botId ?? null,
    loop.prompt ?? null,
    loop.promptFile ?? null,
    loop.promptInline ? 1 : 0,
    at,
    Number(loop.lastRound ?? 0),
    Number(loop.failStreak ?? 0),
  );
  return id;
}

/** Runtime fields of one running round: the row follows the job it belongs to. */

/** The round counter on the loop row: ensureLoop writes it only on first insert; every round advances it after that. */
export function touchLoop(
  db: SqliteDb,
  {
    loopId,
    round,
    runId = null,
    at = Date.now(),
  }: { loopId?: unknown; round?: unknown; runId?: unknown; at?: number } = {},
): void {
  db.query("UPDATE loops SET last_round = ?, last_run_id = ?, last_run_at = ? WHERE id = ?").run(
    Number(round),
    runId == null ? null : String(runId),
    Number(at),
    String(loopId),
  );
}

/** Whole-row upsert of the loop definition: create, change cron/title/bot, pause and resume all go through here. */

export function saveLoop(db: SqliteDb, loop: LoopRecord, at: number = Date.now()): string {
  const id = String(loop?.id ?? "");
  if (!id) throw new Error("saveLoop needs an id");
  db.query(`INSERT INTO loops (id,title,cron,state,bot_id,prompt,prompt_file,prompt_inline,created_at,last_run_at,last_run_id,last_round,last_outcome,last_skip_at,fail_streak,last_message_id)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET title=excluded.title, cron=excluded.cron, state=excluded.state, bot_id=excluded.bot_id,
              prompt=excluded.prompt, prompt_file=excluded.prompt_file, prompt_inline=excluded.prompt_inline,
              last_run_at=excluded.last_run_at, last_run_id=excluded.last_run_id, last_round=excluded.last_round,
              last_outcome=excluded.last_outcome, last_skip_at=excluded.last_skip_at, fail_streak=excluded.fail_streak,
              last_message_id=excluded.last_message_id, created_at=excluded.created_at`).run(
    id,
    loop.title ?? null,
    String(loop.cron ?? ""),
    String(loop.state ?? "armed"),
    loop.botId ?? null,
    loop.prompt ?? null,
    loop.promptFile ?? null,
    loop.promptInline ? 1 : 0,
    Date.parse(String(loop.createdAt ?? "")) || at,
    Date.parse(String(loop.lastRunAt ?? "")) || null,
    loop.lastRunId ?? null,
    Number(loop.lastRound ?? 0),
    loop.lastOutcome ?? null,
    Date.parse(String(loop.lastSkipAt ?? "")) || null,
    Number(loop.failStreak ?? 0),
    loop.lastMessageId ?? null,
  );
  return id;
}

/** Deleting a loop means deleting everything about it in the db: the rounds' jobs, schedules pointing at rounds, round rows, the definition row. The id is released with it. */

export function purgeLoop(
  db: SqliteDb,
  loopId: unknown,
  jobIds: Array<string | number> = [],
): void {
  const id = String(loopId ?? "");
  db.transaction(() => {
    const rows = db
      .query(`SELECT job_id AS id FROM loop_rounds WHERE loop_id = ? AND job_id IS NOT NULL
              UNION SELECT id FROM jobs WHERE target_loop_round_id IN (SELECT id FROM loop_rounds WHERE loop_id = ?)`)
      .all(id, id);
    const ids = new Set(rows.map((row) => Number(row.id)));
    const runId = new RegExp(`^${id}-r\\d+$`);
    for (const row of db
      .query("SELECT id, dedupe_id FROM jobs WHERE kind = 'loop' AND substr(dedupe_id, 1, ?) = ?")
      .all(id.length + 2, `${id}-r`)) {
      if (runId.test(String(row.dedupe_id))) ids.add(Number(row.id));
    }
    for (const jobId of jobIds) {
      const n = Number(String(jobId).replace(/^job-/, ""));
      if (Number.isFinite(n)) ids.add(n);
    }
    const drop = db.prepare("DELETE FROM jobs WHERE id = ?");
    for (const jobId of ids) drop.run(jobId);
    db.query("DELETE FROM loop_rounds WHERE loop_id = ?").run(id);
    db.query("DELETE FROM loops WHERE id = ?").run(id);
  })();
}

/** Conversation columns that only existed in the projection: each write lands on the row directly. */

export function setRoundHarnessFile(db: SqliteDb, roundId: unknown, file: unknown): boolean {
  const result = db
    .query("UPDATE loop_rounds SET harness_session_file = ? WHERE id = ?")
    .run(file == null ? null : String(file), Number(roundId));
  return result.changes === 1;
}

export function appendLoopRoundStamp(db: SqliteDb, atMs: number): void {
  db.query("INSERT OR IGNORE INTO loop_round_stamps (at) VALUES (?)").run(Number(atMs));
  db.query(
    "DELETE FROM loop_round_stamps WHERE at NOT IN (SELECT at FROM loop_round_stamps ORDER BY at DESC LIMIT 400)",
  ).run();
}

export function attachRoundThread(
  db: SqliteDb,
  {
    loopId,
    round,
    messageTs,
    channel = null,
    at = Date.now(),
  }: {
    loopId?: unknown;
    round?: unknown;
    messageTs?: unknown;
    channel?: unknown;
    at?: number;
  } = {},
): number | null {
  if (!messageTs) return null;
  const threadId = ensureThread(db, {
    threadTs: String(messageTs),
    channel,
    origin: "loop_result",
    at,
  });
  db.query("UPDATE loop_rounds SET thread_id = ? WHERE loop_id = ? AND round = ?").run(
    threadId,
    String(loopId),
    Number(round),
  );
  return threadId;
}
