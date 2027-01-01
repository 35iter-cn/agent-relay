import type { DbRow, SqliteDb } from "../storage.ts";
import type { InboundAttachment } from "../shared/messaging.ts";
import { Turn, type TurnOrigin, type TurnState, type TurnStatus } from "./model.ts";

function num(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function jsonArray<T>(value: unknown): T[] {
  if (typeof value !== "string" || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function jsonObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export class TurnStore {
  constructor(private readonly db: SqliteDb) {}

  private fromRow(row: DbRow): Turn {
    const state: TurnState = {
      id: String(row.id),
      conversationId: num(row.conversation_id),
      loopId: row.loop_id == null ? null : String(row.loop_id),
      loopRoundId: num(row.loop_round_id),
      origin: String(row.origin) as TurnOrigin,
      status: String(row.status) as TurnStatus,
      promptText: String(row.prompt_text ?? ""),
      promptFile: row.prompt_file == null ? null : String(row.prompt_file),
      promptName: row.prompt_name == null ? null : String(row.prompt_name),
      name: row.name == null ? null : String(row.name),
      dedupeId: row.dedupe_id == null ? null : String(row.dedupe_id),
      botId: row.bot_id == null ? null : String(row.bot_id),
      channel: row.channel == null ? null : String(row.channel),
      thread: row.thread == null ? null : String(row.thread),
      replyTo: row.reply_to == null ? null : String(row.reply_to),
      messageId: row.message_id == null ? null : String(row.message_id),
      rootText: String(row.root_text ?? ""),
      boundKey: row.bound_key == null ? null : String(row.bound_key),
      channelPost: row.channel_post == null ? null : String(row.channel_post),
      authorId: row.author_id == null ? null : String(row.author_id),
      authorBotId: row.author_bot_id == null ? null : String(row.author_bot_id),
      authorUsername: row.author_username == null ? null : String(row.author_username),
      authorType: row.author_type == null ? null : String(row.author_type),
      mentioned: jsonArray<string>(row.mentioned),
      attachments: jsonArray<InboundAttachment>(row.attachments),
      noticeId: num(row.notice_id),
      noticeSent: Boolean(row.notice_sent),
      createdAt: Number(row.created_at ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
      dueAt: num(row.due_at),
      expiresAt: num(row.expires_at),
      lateMs: num(row.late_ms),
      elapsedMs: num(row.elapsed_ms),
      attempts: Number(row.attempts ?? 1),
      retryAt: num(row.retry_at),
      emptyRetryAt: num(row.empty_retry_at),
      waitFor: row.wait_for == null ? null : String(row.wait_for),
      waitLoggedAt: num(row.wait_logged_at),
      errorCode: row.error_code == null ? null : String(row.error_code),
      errorText: row.error_text == null ? null : String(row.error_text),
      resultText: row.result_text == null ? null : String(row.result_text),
      raw: row.raw == null ? null : String(row.raw),
      noop: Boolean(row.noop),
      auto: row.auto == null ? null : String(row.auto),
      mergedInto: row.merged_into == null ? null : String(row.merged_into),
      retriedBy: row.retried_by == null ? null : String(row.retried_by),
      chain: Number(row.chain ?? 0),
      agentSessionId: row.agent_session_id == null ? null : String(row.agent_session_id),
      instanceId: row.instance_id == null ? null : String(row.instance_id),
      lease:
        row.lease_pid != null ||
        row.lease_start_ticks != null ||
        row.lease_pool_id != null ||
        row.lease_session_id != null ||
        row.lease_started_at != null
          ? {
              pid: num(row.lease_pid),
              startTicks: row.lease_start_ticks == null ? null : String(row.lease_start_ticks),
              poolId: row.lease_pool_id == null ? null : String(row.lease_pool_id),
              sessionId: row.lease_session_id == null ? null : String(row.lease_session_id),
              startedAt: num(row.lease_started_at),
            }
          : null,
      startedAt: num(row.started_at),
      turnStartedAt: num(row.turn_started_at),
      turnWaitingAt: num(row.turn_waiting_at),
      waitingFirstFrame: Boolean(row.waiting_first_frame),
      activityOpen: jsonObject(row.activity_open),
      activityAt: num(row.activity_at),
      lastActivityAt: num(row.last_activity_at),
      stallNotifiedAt: num(row.stall_notified_at),
      stallSilenceMs: num(row.stall_silence_ms),
      stallReason: row.stall_reason == null ? null : String(row.stall_reason),
      stallTool: row.stall_tool == null ? null : String(row.stall_tool),
      stallRunningMs: num(row.stall_running_ms),
      stallCancelled: Boolean(row.stall_cancelled),
      askDeclines: Number(row.ask_declines ?? 0),
      askDeclinedAt: num(row.ask_declined_at),
      askRestart: Boolean(row.ask_restart),
      loopNoticeAt: num(row.loop_notice_at),
      loopNoticeCount: Number(row.loop_notice_count ?? 0),
      loopParkedAt: num(row.loop_parked_at),
      parkedRoundMinutes: num(row.parked_round_minutes),
      cutoffAt: num(row.cutoff_at),
      cutoffBasis: row.cutoff_basis == null ? null : String(row.cutoff_basis),
      autoTerminated: row.auto_terminated == null ? null : String(row.auto_terminated),
    };
    return new Turn(state);
  }

  get(id: string): Turn | null {
    const normalized = id.startsWith("turn-") ? id : `turn-${id}`;
    const row = this.db.query("SELECT * FROM turns WHERE id = ?").get(normalized);
    return row ? this.fromRow(row) : null;
  }

  getRaw(id: string): Turn | null {
    const row =
      this.db.query("SELECT * FROM turns WHERE id = ?").get(id) ??
      this.db.query("SELECT * FROM turns WHERE id = ?").get(`turn-${id}`);
    return row ? this.fromRow(row) : null;
  }

  list(): Turn[] {
    return this.db
      .query("SELECT * FROM turns ORDER BY created_at, id")
      .all()
      .map((row) => this.fromRow(row));
  }

  listNonFinished(): Turn[] {
    return this.db
      .query(
        "SELECT * FROM turns WHERE status IN ('queued','running','answered','retrying') ORDER BY created_at, id",
      )
      .all()
      .map((row) => this.fromRow(row));
  }

  queued(): Turn[] {
    return this.db
      .query("SELECT * FROM turns WHERE status = 'queued' ORDER BY created_at, id")
      .all()
      .map((row) => this.fromRow(row));
  }

  queuedCount(): number {
    const row = this.db.query("SELECT COUNT(*) AS n FROM turns WHERE status = 'queued'").get() as {
      n: number;
    };
    return Number(row?.n ?? 0);
  }

  runningCount(): number {
    const row = this.db.query("SELECT COUNT(*) AS n FROM turns WHERE status = 'running'").get() as {
      n: number;
    };
    return Number(row?.n ?? 0);
  }

  activeForConversation(conversationId: number): Turn | null {
    const row = this.db
      .query(
        `SELECT * FROM turns WHERE conversation_id = ? AND status IN ('running','answered','retrying')
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(conversationId);
    return row ? this.fromRow(row) : null;
  }

  latestForConversation(conversationId: number): Turn | null {
    const row = this.db
      .query(
        "SELECT * FROM turns WHERE conversation_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1",
      )
      .get(conversationId);
    return row ? this.fromRow(row) : null;
  }

  latestForRound(roundId: number): Turn | null {
    const row = this.db
      .query("SELECT * FROM turns WHERE loop_round_id = ? ORDER BY updated_at DESC LIMIT 1")
      .get(roundId);
    return row ? this.fromRow(row) : null;
  }

  byDedupe(dedupeId: string): Turn | null {
    const row = this.db.query("SELECT * FROM turns WHERE dedupe_id = ? LIMIT 1").get(dedupeId);
    return row ? this.fromRow(row) : null;
  }

  byName(name: string): Turn | null {
    const row = this.db
      .query("SELECT * FROM turns WHERE name = ? ORDER BY created_at DESC LIMIT 1")
      .get(name);
    return row ? this.fromRow(row) : null;
  }

  retryingDue(nowMs: number): Turn[] {
    return this.db
      .query(
        `SELECT * FROM turns WHERE status = 'retrying' AND (retry_at IS NULL OR retry_at <= ?) ORDER BY updated_at`,
      )
      .all(nowMs)
      .map((row) => this.fromRow(row));
  }

  /** Next id allocation, exposed as `turn-N`. */
  nextId(): string {
    const row = this.db.query("SELECT COALESCE(MAX(id), 'turn-0') AS id FROM turns").get() as {
      id: string;
    };
    const match = /^turn-(\d+)$/.exec(String(row?.id ?? ""));
    let max = 0;
    if (match) max = Number(match[1]);
    else {
      const rows = this.db.query("SELECT id FROM turns WHERE id LIKE 'turn-%'").all();
      for (const item of rows) {
        const m = /^turn-(\d+)$/.exec(String(item.id));
        if (m) max = Math.max(max, Number(m[1]));
      }
    }
    return `turn-${max + 1}`;
  }

  insert(turn: Turn): Turn {
    const s = turn.state;
    this.db
      .query(
        `INSERT INTO turns (
          id, conversation_id, loop_id, loop_round_id, origin, status, prompt_text, prompt_file,
          prompt_name, name, dedupe_id, bot_id, channel, thread, reply_to, message_id, root_text,
          bound_key, channel_post, author_id, author_bot_id, author_username, author_type,
          mentioned, attachments, notice_id, notice_sent, created_at, updated_at, due_at,
          expires_at, late_ms, elapsed_ms, attempts, retry_at, empty_retry_at, wait_for,
          wait_logged_at, error_code, error_text, result_text, raw, noop, auto, merged_into,
          retried_by, chain, agent_session_id, instance_id, lease_pid, lease_start_ticks,
          lease_pool_id, lease_session_id, lease_started_at, started_at, turn_started_at,
          turn_waiting_at, waiting_first_frame, activity_open, activity_at, last_activity_at,
          stall_notified_at, stall_silence_ms, stall_reason, stall_tool, stall_running_ms,
          stall_cancelled, ask_declines, ask_declined_at, ask_restart, loop_notice_at,
          loop_notice_count, loop_parked_at, parked_round_minutes, cutoff_at, cutoff_basis,
          auto_terminated
        ) VALUES (
          ${Array.from({ length: 77 }, () => "?").join(",")}
        )`,
      )
      .run(
        s.id,
        s.conversationId,
        s.loopId,
        s.loopRoundId,
        s.origin,
        s.status,
        s.promptText,
        s.promptFile,
        s.promptName,
        s.name,
        s.dedupeId,
        s.botId,
        s.channel,
        s.thread,
        s.replyTo,
        s.messageId,
        s.rootText,
        s.boundKey,
        s.channelPost,
        s.authorId,
        s.authorBotId,
        s.authorUsername,
        s.authorType,
        JSON.stringify(s.mentioned ?? []),
        JSON.stringify(s.attachments ?? []),
        s.noticeId,
        s.noticeSent ? 1 : 0,
        s.createdAt,
        s.updatedAt,
        s.dueAt,
        s.expiresAt,
        s.lateMs,
        s.elapsedMs,
        s.attempts,
        s.retryAt,
        s.emptyRetryAt,
        s.waitFor,
        s.waitLoggedAt,
        s.errorCode,
        s.errorText,
        s.resultText,
        s.raw,
        s.noop ? 1 : 0,
        s.auto,
        s.mergedInto,
        s.retriedBy,
        s.chain,
        s.agentSessionId,
        s.instanceId,
        s.lease?.pid ?? null,
        s.lease?.startTicks ?? null,
        s.lease?.poolId ?? null,
        s.lease?.sessionId ?? null,
        s.lease?.startedAt ?? null,
        s.startedAt,
        s.turnStartedAt,
        s.turnWaitingAt,
        s.waitingFirstFrame ? 1 : 0,
        s.activityOpen ? JSON.stringify(s.activityOpen) : null,
        s.activityAt,
        s.lastActivityAt,
        s.stallNotifiedAt,
        s.stallSilenceMs,
        s.stallReason,
        s.stallTool,
        s.stallRunningMs,
        s.stallCancelled ? 1 : 0,
        s.askDeclines,
        s.askDeclinedAt,
        s.askRestart ? 1 : 0,
        s.loopNoticeAt,
        s.loopNoticeCount,
        s.loopParkedAt,
        s.parkedRoundMinutes,
        s.cutoffAt,
        s.cutoffBasis,
        s.autoTerminated,
      );
    return turn;
  }

  save(turn: Turn): void {
    const s = turn.state;
    const validStatuses = new Set([
      "queued",
      "running",
      "answered",
      "retrying",
      "done",
      "failed",
      "cancelled",
      "interrupted",
    ]);
    if (!validStatuses.has(s.status)) return;
    this.db
      .query(
        `UPDATE turns SET
          conversation_id = ?, loop_id = ?, loop_round_id = ?, origin = ?, status = ?,
          prompt_text = ?, prompt_file = ?, prompt_name = ?, name = ?, dedupe_id = ?, bot_id = ?,
          channel = ?, thread = ?, reply_to = ?, message_id = ?, root_text = ?, bound_key = ?,
          channel_post = ?, author_id = ?, author_bot_id = ?, author_username = ?, author_type = ?,
          mentioned = ?, attachments = ?, notice_id = ?, notice_sent = ?, updated_at = ?, due_at = ?,
          expires_at = ?, late_ms = ?, elapsed_ms = ?, attempts = ?, retry_at = ?, empty_retry_at = ?,
          wait_for = ?, wait_logged_at = ?, error_code = ?, error_text = ?, result_text = ?, raw = ?,
          noop = ?, auto = ?, merged_into = ?, retried_by = ?, chain = ?, agent_session_id = ?,
          instance_id = ?, lease_pid = ?, lease_start_ticks = ?, lease_pool_id = ?,
          lease_session_id = ?, lease_started_at = ?, started_at = ?, turn_started_at = ?,
          turn_waiting_at = ?, waiting_first_frame = ?, activity_open = ?, activity_at = ?,
          last_activity_at = ?, stall_notified_at = ?, stall_silence_ms = ?, stall_reason = ?,
          stall_tool = ?, stall_running_ms = ?, stall_cancelled = ?, ask_declines = ?,
          ask_declined_at = ?, ask_restart = ?, loop_notice_at = ?, loop_notice_count = ?,
          loop_parked_at = ?, parked_round_minutes = ?, cutoff_at = ?, cutoff_basis = ?,
          auto_terminated = ?
         WHERE id = ?`,
      )
      .run(
        s.conversationId,
        s.loopId,
        s.loopRoundId,
        s.origin,
        s.status,
        s.promptText,
        s.promptFile,
        s.promptName,
        s.name,
        s.dedupeId,
        s.botId,
        s.channel,
        s.thread,
        s.replyTo,
        s.messageId,
        s.rootText,
        s.boundKey,
        s.channelPost,
        s.authorId,
        s.authorBotId,
        s.authorUsername,
        s.authorType,
        JSON.stringify(s.mentioned ?? []),
        JSON.stringify(s.attachments ?? []),
        s.noticeId,
        s.noticeSent ? 1 : 0,
        s.updatedAt,
        s.dueAt,
        s.expiresAt,
        s.lateMs,
        s.elapsedMs,
        s.attempts,
        s.retryAt,
        s.emptyRetryAt,
        s.waitFor,
        s.waitLoggedAt,
        s.errorCode,
        s.errorText,
        s.resultText,
        s.raw,
        s.noop ? 1 : 0,
        s.auto,
        s.mergedInto,
        s.retriedBy,
        s.chain,
        s.agentSessionId,
        s.instanceId,
        s.lease?.pid ?? null,
        s.lease?.startTicks ?? null,
        s.lease?.poolId ?? null,
        s.lease?.sessionId ?? null,
        s.lease?.startedAt ?? null,
        s.startedAt,
        s.turnStartedAt,
        s.turnWaitingAt,
        s.waitingFirstFrame ? 1 : 0,
        s.activityOpen ? JSON.stringify(s.activityOpen) : null,
        s.activityAt,
        s.lastActivityAt,
        s.stallNotifiedAt,
        s.stallSilenceMs,
        s.stallReason,
        s.stallTool,
        s.stallRunningMs,
        s.stallCancelled ? 1 : 0,
        s.askDeclines,
        s.askDeclinedAt,
        s.askRestart ? 1 : 0,
        s.loopNoticeAt,
        s.loopNoticeCount,
        s.loopParkedAt,
        s.parkedRoundMinutes,
        s.cutoffAt,
        s.cutoffBasis,
        s.autoTerminated,
        s.id,
      );
  }

  delete(id: string): void {
    this.db.query("DELETE FROM turns WHERE id = ?").run(id);
  }

  pruneFinished(cutoffMs: number): number {
    const result = this.db
      .query(
        "DELETE FROM turns WHERE status IN ('done','failed','cancelled','interrupted') AND updated_at < ?",
      )
      .run(cutoffMs);
    return result.changes;
  }

  addSteer(
    turnId: string,
    steer: {
      ts: string | null;
      messageId: string | null;
      at: number;
      text: string;
      disposition: string | null;
      kind?: string | null;
    },
  ): void {
    const row = this.db
      .query("SELECT COALESCE(MAX(seq), 0) AS max FROM turn_steers WHERE turn_id = ?")
      .get(turnId) as { max: number };
    this.db
      .query(
        `INSERT INTO turn_steers (turn_id, seq, ts, message_id, at, text, chars, disposition, consumed, kind)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        turnId,
        Number(row?.max ?? 0) + 1,
        steer.ts,
        steer.messageId,
        steer.at,
        steer.text,
        steer.text.length,
        steer.disposition,
        steer.kind ?? null,
      );
  }

  listSteers(turnId: string): Array<Record<string, unknown>> {
    return this.db
      .query("SELECT * FROM turn_steers WHERE turn_id = ? ORDER BY seq")
      .all(turnId) as Array<Record<string, unknown>>;
  }

  countNonFinished(): number {
    const row = this.db
      .query(
        "SELECT COUNT(*) AS n FROM turns WHERE status IN ('queued','running','answered','retrying')",
      )
      .get() as { n: number };
    return Number(row?.n ?? 0);
  }
}
