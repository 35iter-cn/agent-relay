import type { SqliteDb } from "../../../../infra/sqlite/types.ts";
import type { ScheduleRepository } from "../../../application/ports/schedules.ts";
import {
  Schedule,
  type ScheduleKind,
  type ScheduleState,
  type ScheduleStatus,
} from "../../../domain/schedules/model.ts";

function num(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export class ScheduleStore implements ScheduleRepository {
  constructor(private readonly db: SqliteDb) {}

  private fromRow(row: Record<string, unknown>): Schedule {
    const state: ScheduleState = {
      id: String(row.id),
      name: String(row.name),
      kind: String(row.kind) as ScheduleKind,
      promptText: String(row.prompt_text ?? ""),
      promptFile: row.prompt_file == null ? null : String(row.prompt_file),
      dueAt: num(row.due_at),
      expiresAt: num(row.expires_at),
      joinCurrent: Boolean(row.join_current),
      lateMs: num(row.late_ms),
      waitLoggedAt: num(row.wait_logged_at),
      status: String(row.status) as ScheduleStatus,
      targetConversationId: num(row.target_conversation_id),
      targetLoopRoundId: num(row.target_loop_round_id),
      channel: row.channel == null ? null : String(row.channel),
      thread: row.thread == null ? null : String(row.thread),
      replyTo: row.reply_to == null ? null : String(row.reply_to),
      botId: row.bot_id == null ? null : String(row.bot_id),
      originTurnId: row.origin_turn_id == null ? null : String(row.origin_turn_id),
      originDepth: Number(row.origin_depth ?? 0),
      firedTurnId: row.fired_turn_id == null ? null : String(row.fired_turn_id),
      errorCode: row.error_code == null ? null : String(row.error_code),
      createdAt: Number(row.created_at ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
    };
    return new Schedule(state);
  }

  byId(id: string): Schedule | null {
    const row = this.db.query("SELECT * FROM schedules WHERE id = ?").get(id);
    return row ? this.fromRow(row) : null;
  }

  byName(name: string): Schedule | null {
    const row = this.db.query("SELECT * FROM schedules WHERE name = ?").get(name);
    return row ? this.fromRow(row) : null;
  }

  list(): Schedule[] {
    return this.db
      .query("SELECT * FROM schedules ORDER BY created_at")
      .all()
      .map((row) => this.fromRow(row));
  }

  due(nowMs: number): Schedule[] {
    return this.db
      .query(
        "SELECT * FROM schedules WHERE status = 'scheduled' AND (due_at IS NULL OR due_at <= ?) ORDER BY due_at, created_at",
      )
      .all(nowMs)
      .map((row) => this.fromRow(row));
  }

  nextId(): string {
    const rows = this.db.query("SELECT id FROM schedules").all();
    let max = 0;
    for (const row of rows) {
      const match = /^schedule-(\d+)$/.exec(String(row.id));
      if (match) max = Math.max(max, Number(match[1]));
    }
    return `schedule-${max + 1}`;
  }

  insert(schedule: Schedule): void {
    const s = schedule.state;
    this.db
      .query(
        `INSERT INTO schedules (
          id, name, kind, prompt_text, prompt_file, due_at, expires_at, join_current, late_ms,
          wait_logged_at, status, target_conversation_id, target_loop_round_id, channel, thread,
          reply_to, bot_id, origin_turn_id, origin_depth, fired_turn_id, error_code,
          created_at, updated_at
        ) VALUES (${Array.from({ length: 23 }, () => "?").join(",")})`,
      )
      .run(
        s.id,
        s.name,
        s.kind,
        s.promptText,
        s.promptFile,
        s.dueAt,
        s.expiresAt,
        s.joinCurrent ? 1 : 0,
        s.lateMs,
        s.waitLoggedAt,
        s.status,
        s.targetConversationId,
        s.targetLoopRoundId,
        s.channel,
        s.thread,
        s.replyTo,
        s.botId,
        s.originTurnId,
        s.originDepth,
        s.firedTurnId,
        s.errorCode,
        s.createdAt,
        s.updatedAt,
      );
  }

  save(schedule: Schedule): void {
    const s = schedule.state;
    this.db
      .query(
        `UPDATE schedules SET status = ?, late_ms = ?, wait_logged_at = ?, channel = ?, thread = ?,
          reply_to = ?, bot_id = ?, fired_turn_id = ?, error_code = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        s.status,
        s.lateMs,
        s.waitLoggedAt,
        s.channel,
        s.thread,
        s.replyTo,
        s.botId,
        s.firedTurnId,
        s.errorCode,
        s.updatedAt,
        s.id,
      );
  }

  countRecentForTarget(input: {
    conversationId: number | null;
    loopRoundId: number | null;
    sinceMs: number;
  }): number {
    if (input.conversationId != null) {
      const row = this.db
        .query(
          "SELECT COUNT(*) AS n FROM schedules WHERE target_conversation_id = ? AND created_at > ?",
        )
        .get(input.conversationId, input.sinceMs) as { n: number };
      return Number(row?.n ?? 0);
    }
    if (input.loopRoundId != null) {
      const row = this.db
        .query(
          "SELECT COUNT(*) AS n FROM schedules WHERE target_loop_round_id = ? AND created_at > ?",
        )
        .get(input.loopRoundId, input.sinceMs) as { n: number };
      return Number(row?.n ?? 0);
    }
    return 0;
  }
}
