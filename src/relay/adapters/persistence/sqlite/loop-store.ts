import type { SqliteDb } from "../../../../infra/sqlite/types.ts";
import type { LoopRecord, LoopState, RoundRecord } from "../../../domain/loops/model.ts";
import type { LoopRepository } from "../../../application/ports/loops.ts";

function num(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function loopFromRow(row: Record<string, unknown>): LoopRecord {
  return {
    id: String(row.id),
    title: row.title == null ? null : String(row.title),
    cron: String(row.cron ?? ""),
    state: String(row.state ?? "armed") as LoopState,
    botId: row.bot_id == null ? null : String(row.bot_id),
    prompt: row.prompt == null ? null : String(row.prompt),
    promptFile: row.prompt_file == null ? null : String(row.prompt_file),
    promptInline: Boolean(row.prompt_inline),
    createdAt: Number(row.created_at ?? 0),
    lastRunAt: num(row.last_run_at),
    lastRunId: row.last_run_id == null ? null : String(row.last_run_id),
    lastRound: Number(row.last_round ?? 0),
    lastOutcome: row.last_outcome == null ? null : String(row.last_outcome),
    lastSkipAt: num(row.last_skip_at),
    failStreak: Number(row.fail_streak ?? 0),
    lastMessageId: row.last_message_id == null ? null : String(row.last_message_id),
    createdBy: row.created_by == null ? null : String(row.created_by),
  };
}

function roundFromRow(row: Record<string, unknown>): RoundRecord {
  return {
    id: Number(row.id),
    loopId: String(row.loop_id),
    round: Number(row.round),
    turnId: row.turn_id == null ? null : String(row.turn_id),
    status: String(row.status ?? "running"),
    outcome: row.outcome == null ? null : String(row.outcome),
    trigger: row.trigger == null ? null : String(row.trigger),
    lateMs: num(row.late_ms),
    error: row.error == null ? null : String(row.error),
    channel: row.channel == null ? null : String(row.channel),
    threadTs: row.thread_ts == null ? null : String(row.thread_ts),
    messageId: row.message_id == null ? null : String(row.message_id),
    rootMessageId: row.root_message_id == null ? null : String(row.root_message_id),
    lastLine: row.last_line == null ? null : String(row.last_line),
    startedAt: Number(row.started_at ?? 0),
    finishedAt: num(row.finished_at),
  };
}

export class LoopStore implements LoopRepository {
  constructor(private readonly db: SqliteDb) {}

  list(): LoopRecord[] {
    return this.db.query("SELECT * FROM loops ORDER BY id").all().map(loopFromRow);
  }

  get(id: string): LoopRecord | null {
    const row = this.db.query("SELECT * FROM loops WHERE id = ?").get(id);
    return row ? loopFromRow(row) : null;
  }

  insert(loop: LoopRecord): void {
    this.db
      .query(
        `INSERT INTO loops (
          id, title, cron, state, bot_id, prompt, prompt_file, prompt_inline, created_at,
          last_run_at, last_run_id, last_round, last_outcome, last_skip_at, fail_streak,
          last_message_id
        ) VALUES (${Array.from({ length: 16 }, () => "?").join(",")})`,
      )
      .run(
        loop.id,
        loop.title,
        loop.cron,
        loop.state,
        loop.botId,
        loop.prompt,
        loop.promptFile,
        loop.promptInline ? 1 : 0,
        loop.createdAt,
        loop.lastRunAt,
        loop.lastRunId,
        loop.lastRound,
        loop.lastOutcome,
        loop.lastSkipAt,
        loop.failStreak,
        loop.lastMessageId,
      );
  }

  save(loop: LoopRecord): void {
    this.db
      .query(
        `UPDATE loops SET title = ?, cron = ?, state = ?, bot_id = ?, prompt = ?, prompt_file = ?,
          prompt_inline = ?, last_run_at = ?, last_run_id = ?, last_round = ?, last_outcome = ?,
          last_skip_at = ?, fail_streak = ?, last_message_id = ?
         WHERE id = ?`,
      )
      .run(
        loop.title,
        loop.cron,
        loop.state,
        loop.botId,
        loop.prompt,
        loop.promptFile,
        loop.promptInline ? 1 : 0,
        loop.lastRunAt,
        loop.lastRunId,
        loop.lastRound,
        loop.lastOutcome,
        loop.lastSkipAt,
        loop.failStreak,
        loop.lastMessageId,
        loop.id,
      );
  }

  delete(id: string): void {
    this.db.query("DELETE FROM loops WHERE id = ?").run(id);
  }

  // rounds
  roundById(id: number): RoundRecord | null {
    const row = this.db.query("SELECT * FROM loop_rounds WHERE id = ?").get(id);
    return row ? roundFromRow(row) : null;
  }

  roundByLoopRound(loopId: string, round: number): RoundRecord | null {
    const row = this.db
      .query("SELECT * FROM loop_rounds WHERE loop_id = ? AND round = ?")
      .get(loopId, round);
    return row ? roundFromRow(row) : null;
  }

  roundByTurn(turnId: string): RoundRecord | null {
    const row = this.db
      .query("SELECT * FROM loop_rounds WHERE turn_id = ? ORDER BY id DESC LIMIT 1")
      .get(turnId);
    return row ? roundFromRow(row) : null;
  }

  rounds(loopId: string, limit = 50): RoundRecord[] {
    return this.db
      .query("SELECT * FROM loop_rounds WHERE loop_id = ? ORDER BY round DESC LIMIT ?")
      .all(loopId, limit)
      .map(roundFromRow);
  }

  listRounds(): RoundRecord[] {
    return this.db
      .query("SELECT * FROM loop_rounds ORDER BY started_at DESC")
      .all()
      .map(roundFromRow);
  }

  insertRound(round: Omit<RoundRecord, "id">): RoundRecord {
    const result = this.db
      .query(
        `INSERT INTO loop_rounds (
          loop_id, round, turn_id, status, outcome, trigger, late_ms, error, channel, thread_ts,
          message_id, root_message_id, last_line, started_at, finished_at
        ) VALUES (${Array.from({ length: 15 }, () => "?").join(",")})`,
      )
      .run(
        round.loopId,
        round.round,
        round.turnId,
        round.status,
        round.outcome,
        round.trigger,
        round.lateMs,
        round.error,
        round.channel,
        round.threadTs,
        round.messageId,
        round.rootMessageId,
        round.lastLine,
        round.startedAt,
        round.finishedAt,
      );
    return this.roundById(Number(result.lastInsertRowid))!;
  }

  saveRound(round: RoundRecord): void {
    this.db
      .query(
        `UPDATE loop_rounds SET turn_id = ?, status = ?, outcome = ?, error = ?, channel = ?,
          thread_ts = ?, message_id = ?, root_message_id = ?, finished_at = ?, last_line = ?
         WHERE id = ?`,
      )
      .run(
        round.turnId,
        round.status,
        round.outcome,
        round.error,
        round.channel,
        round.threadTs,
        round.messageId,
        round.rootMessageId,
        round.finishedAt,
        round.lastLine,
        round.id,
      );
  }

  countRoundsSince(sinceMs: number): number {
    const row = this.db
      .query("SELECT COUNT(*) AS n FROM loop_rounds WHERE started_at >= ?")
      .get(sinceMs) as { n: number };
    return Number(row?.n ?? 0);
  }

  purgeLoopRounds(loopId: string): void {
    this.db.query("DELETE FROM loop_rounds WHERE loop_id = ?").run(loopId);
  }
}
