import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { SqliteDb, SqlValue } from "../../storage.ts";
import { iso } from "./mappers.ts";
import { readRoundLines, type RoundEntry } from "./loop-history.ts";

const text = (value: SqlValue | undefined): string | null => (value == null ? null : String(value));
const numOrNull = (value: SqlValue | undefined): number | null =>
  value == null ? null : Number(value);

/** History rows never carry a session id: reads derive it through the round's own job row, and the file
 * path comes off the round's stored handle. One copy of each fact, derived at use time. */
export function createRoundHistoryRepository(db: SqliteDb) {
  const SELECT = `SELECT h.run_id AS runId, h.at_ms AS atMs, h.loop_id AS loopId, h.round,
             h.round_id AS roundId, h.job_id AS jobId, h.trigger, h.outcome, h.error, h.output,
             h.late_ms AS lateMs, h.message_id AS messageId, h.key, h.bot,
             (SELECT j.agent_session_id FROM jobs j WHERE j.id = CAST(replace(h.job_id, 'job-', '') AS INTEGER)) AS agentSessionId,
             COALESCE(
               (SELECT r.harness_session_file FROM loop_rounds r WHERE r.id = h.round_id),
               (SELECT c.harness_session_file FROM jobs jj
                  JOIN conversations c ON c.id = jj.conversation_id
                 WHERE jj.key = h.key AND jj.conversation_id IS NOT NULL
                 ORDER BY jj.id DESC LIMIT 1)
             ) AS sessionFile
        FROM round_history h`;

  const toEntry = (
    row: Record<string, SqlValue | undefined> | null | undefined,
  ): RoundEntry | null => {
    if (!row) return null;
    return {
      runId: text(row.runId) ?? undefined,
      at: row.atMs == null ? undefined : (iso(Number(row.atMs)) ?? undefined),
      loopId: text(row.loopId) ?? undefined,
      round: numOrNull(row.round) ?? undefined,
      roundId: numOrNull(row.roundId),
      jobId: text(row.jobId),
      trigger: text(row.trigger),
      outcome: text(row.outcome),
      error: text(row.error),
      output: text(row.output) ?? undefined,
      lateMs: numOrNull(row.lateMs),
      messageId: text(row.messageId),
      key: text(row.key),
      bot: text(row.bot),
      agentSessionId: text(row.agentSessionId),
      sessionFile: text(row.sessionFile),
    };
  };

  const upsert = db.prepare(`INSERT INTO round_history
        (run_id,loop_id,round,round_id,job_id,at_ms,trigger,outcome,error,output,late_ms,message_id,key,bot)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(run_id) DO UPDATE SET
       loop_id = excluded.loop_id, round = excluded.round, round_id = excluded.round_id,
       job_id = excluded.job_id, at_ms = excluded.at_ms, trigger = excluded.trigger,
       outcome = excluded.outcome, error = excluded.error, output = excluded.output,
       late_ms = excluded.late_ms, message_id = excluded.message_id, key = excluded.key,
       bot = excluded.bot`);

  return {
    appendRound(loopId: string, entry: RoundEntry): void {
      const runId = String(entry?.runId ?? "");
      if (!runId) return;
      upsert.run(
        runId,
        String(entry.loopId ?? loopId),
        Number(entry.round ?? 0),
        entry.roundId == null ? null : Number(entry.roundId),
        entry.jobId == null ? null : String(entry.jobId),
        Date.parse(String(entry.at ?? "")) || Date.now(),
        entry.trigger == null ? null : String(entry.trigger),
        entry.outcome == null ? null : String(entry.outcome),
        entry.error == null ? null : String(entry.error),
        entry.output == null ? null : String(entry.output),
        entry.lateMs == null ? null : Number(entry.lateMs),
        entry.messageId == null ? null : String(entry.messageId),
        entry.key == null ? null : String(entry.key),
        entry.bot == null ? null : String(entry.bot),
      );
    },
    findRound(runId: unknown): RoundEntry | null {
      const id = String(runId ?? "");
      if (!id) return null;
      return toEntry(db.query(`${SELECT} WHERE h.run_id = ?`).get(id));
    },
    listRounds(loopId: string, { limit = 20 }: { limit?: number } = {}): RoundEntry[] {
      const rows = db
        .query(`${SELECT} WHERE h.loop_id = ? ORDER BY h.id DESC LIMIT ?`)
        .all(String(loopId ?? ""), Math.max(1, Number(limit) || 20));
      return (rows as Array<Record<string, SqlValue | undefined>>)
        .map(toEntry)
        .filter((entry): entry is RoundEntry => Boolean(entry));
    },
    removeLoopHistory(loopId: string): void {
      db.query("DELETE FROM round_history WHERE loop_id = ?").run(String(loopId ?? ""));
    },
  };
}

/** Idempotent JSONL→SQLite backfill. Runs after every open (writes and reads); the unique run_id key makes
 * repeated passes incremental top-ups, so late appends from an old daemon during an upgrade window are
 * picked up by the next run without any marker bookkeeping. */
export function importLegacyLedger(db: SqliteDb, dir: string): number {
  if (!existsSync(dir)) return 0;
  const repo = createRoundHistoryRepository(db);
  let imported = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    for (const entry of readRoundLines(join(dir, name))) {
      const runId = String(entry?.runId ?? "");
      if (!runId) continue;
      repo.appendRound(String(entry.loopId ?? name.replace(/\.jsonl$/, "")), entry);
      imported += 1;
    }
  }
  return imported;
}
