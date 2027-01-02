import type { DbRow, SqliteDb } from "../../../../infra/sqlite/types.ts";
import { Conversation, type ConversationState } from "../../../domain/conversations/model.ts";
import type {
  ConversationRepository,
  HarnessSessionLocation,
} from "../../../application/ports/conversations.ts";

interface ConversationRow extends DbRow {
  id: number;
  thread_id: number;
  thread_ts: string;
  channel: string;
  root_text: string | null;
  root_message_id: string | null;
  bot_id: string;
  agent_session_id: string | null;
  active_turn_id: string | null;
  reset_pending: number;
  reset_reason: string | null;
  soul_id: number | null;
  created_at: number;
  updated_at: number;
}

export class ConversationStore implements ConversationRepository {
  constructor(private readonly db: SqliteDb) {}

  private fromRow(row: ConversationRow): Conversation {
    return new Conversation({
      id: Number(row.id),
      threadId: Number(row.thread_id),
      threadTs: String(row.thread_ts),
      channel: String(row.channel),
      rootText: row.root_text ?? null,
      rootMessageId: row.root_message_id ?? null,
      botId: String(row.bot_id),
      agentSessionId: row.agent_session_id ?? null,
      activeTurnId: row.active_turn_id ?? null,
      resetPending: Boolean(row.reset_pending),
      resetReason: row.reset_reason ?? null,
      soulId: row.soul_id == null ? null : Number(row.soul_id),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    });
  }

  private selectOne(where: string, ...params: (string | number)[]): Conversation | null {
    const row = this.db
      .query(
        `SELECT c.*, t.thread_ts, t.channel, t.root_text, t.root_message_id
         FROM conversations c JOIN threads t ON t.id = c.thread_id
         WHERE ${where} LIMIT 1`,
      )
      .get(...params) as ConversationRow | null;
    return row ? this.fromRow(row) : null;
  }

  byId(id: number): Conversation | null {
    return this.selectOne("c.id = ?", id);
  }

  byThread(threadTs: string, botId: string): Conversation | null {
    return this.selectOne("t.thread_ts = ? AND c.bot_id = ?", threadTs, botId);
  }

  byThreadAll(threadTs: string): Conversation[] {
    const rows = this.db
      .query(
        `SELECT c.*, t.thread_ts, t.channel, t.root_text, t.root_message_id
         FROM conversations c JOIN threads t ON t.id = c.thread_id
         WHERE t.thread_ts = ? ORDER BY c.id`,
      )
      .all(threadTs) as ConversationRow[];
    return rows.map((row) => this.fromRow(row));
  }

  list(): Conversation[] {
    const rows = this.db
      .query(
        `SELECT c.*, t.thread_ts, t.channel, t.root_text, t.root_message_id
         FROM conversations c JOIN threads t ON t.id = c.thread_id ORDER BY c.id`,
      )
      .all() as ConversationRow[];
    return rows.map((row) => this.fromRow(row));
  }

  ensureThread(input: {
    threadTs: string;
    channel: string;
    origin?: string;
    rootText?: string | null;
    rootMessageId?: string | null;
    now: number;
  }): number {
    const existing = this.db
      .query("SELECT id FROM threads WHERE thread_ts = ?")
      .get(input.threadTs) as { id: number } | null;
    if (existing) {
      if (input.rootMessageId) {
        this.db
          .query(
            "UPDATE threads SET root_message_id = COALESCE(root_message_id, ?), channel = COALESCE(channel, ?) WHERE id = ?",
          )
          .run(input.rootMessageId, input.channel, existing.id);
      }
      return Number(existing.id);
    }
    const result = this.db
      .query(
        `INSERT INTO threads (thread_ts, channel, origin, root_text, root_message_id, last_msg_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.threadTs,
        input.channel,
        input.origin ?? "user",
        input.rootText ?? null,
        input.rootMessageId ?? input.threadTs,
        input.now,
        input.now,
      );
    return Number(result.lastInsertRowid);
  }

  insert(threadId: number, botId: string, now: number): Conversation {
    const result = this.db
      .query(
        "INSERT INTO conversations (thread_id, bot_id, created_at, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run(threadId, botId, now, now);
    return this.byId(Number(result.lastInsertRowid))!;
  }

  save(state: ConversationState): void {
    this.db
      .query(
        `UPDATE conversations
         SET agent_session_id = ?, active_turn_id = ?, reset_pending = ?, reset_reason = ?,
             soul_id = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        state.agentSessionId,
        state.activeTurnId,
        state.resetPending ? 1 : 0,
        state.resetReason,
        state.soulId,
        state.updatedAt,
        state.id,
      );
  }

  touchThread(
    threadId: number,
    at: number,
    rootText?: string | null,
    rootMessageId?: string | null,
  ) {
    this.db
      .query(
        `UPDATE threads SET last_msg_at = ?,
           root_text = COALESCE(root_text, ?),
           root_message_id = COALESCE(root_message_id, ?)
         WHERE id = ?`,
      )
      .run(at, rootText ?? null, rootMessageId ?? null, threadId);
  }

  threadMessageId(threadId: number): string | null {
    const row = this.db
      .query("SELECT root_message_id, thread_ts FROM threads WHERE id = ?")
      .get(threadId) as { root_message_id: string | null; thread_ts: string } | null;
    return row?.root_message_id ?? row?.thread_ts ?? null;
  }

  threadTsFor(threadId: number): string | null {
    const row = this.db.query("SELECT thread_ts FROM threads WHERE id = ?").get(threadId) as {
      thread_ts: string;
    } | null;
    return row?.thread_ts ?? null;
  }

  channelForThread(threadId: number): string | null {
    const row = this.db.query("SELECT channel FROM threads WHERE id = ?").get(threadId) as {
      channel: string;
    } | null;
    return row?.channel ?? null;
  }

  touchThreadActivity(threadId: number, at: number): void {
    this.db.query("UPDATE threads SET last_msg_at = ? WHERE id = ?").run(at, threadId);
  }

  blankAgentSessions(conversationId: number): void {
    this.db
      .query("UPDATE turns SET agent_session_id = NULL WHERE conversation_id = ?")
      .run(conversationId);
    this.db
      .query("UPDATE conversations SET agent_session_id = NULL WHERE id = ?")
      .run(conversationId);
  }

  setAgentSession(conversationId: number, sessionId: string | null): void {
    this.db
      .query("UPDATE conversations SET agent_session_id = ? WHERE id = ?")
      .run(sessionId, conversationId);
  }

  latestAgentSession(conversationId: number): string | null {
    const row = this.db
      .query("SELECT agent_session_id FROM conversations WHERE id = ?")
      .get(conversationId) as { agent_session_id: string | null } | null;
    return row?.agent_session_id ?? null;
  }

  locateHarnessSession(sessionId: string): HarnessSessionLocation | null {
    const id = String(sessionId ?? "").trim();
    if (!id) return null;
    const rows = this.db
      .query(
        `SELECT t.id AS turn_id, t.conversation_id, t.loop_id, t.loop_round_id, t.bot_id AS turn_bot,
                t.channel AS turn_channel, t.thread AS turn_thread,
                c.bot_id AS conv_bot, th.thread_ts, th.channel AS thread_channel,
                r.round, r.thread_ts AS round_thread, r.channel AS round_channel
         FROM turns t
         LEFT JOIN conversations c ON c.id = t.conversation_id
         LEFT JOIN threads th ON th.id = c.thread_id
         LEFT JOIN loop_rounds r ON r.id = t.loop_round_id
         WHERE t.agent_session_id = ?
         ORDER BY t.updated_at DESC`,
      )
      .all(id) as Array<Record<string, unknown>>;
    const unique = new Map<string, HarnessSessionLocation>();
    for (const row of rows) {
      const conversationId = row.conversation_id == null ? null : Number(row.conversation_id);
      const loopRoundId = row.loop_round_id == null ? null : Number(row.loop_round_id);
      const channel = String(row.thread_channel ?? row.turn_channel ?? row.round_channel ?? "");
      const thread = String(row.thread_ts ?? row.turn_thread ?? row.round_thread ?? "");
      const botId = String(row.conv_bot ?? row.turn_bot ?? "");
      const location: HarnessSessionLocation = {
        conversationId,
        loopRoundId,
        loopId: row.loop_id == null ? null : String(row.loop_id),
        round: row.round == null ? null : Number(row.round),
        channel,
        thread,
        botId,
        ambiguous: false,
      };
      unique.set(
        `${conversationId ?? "-"}|${loopRoundId ?? "-"}|${channel}|${thread}|${botId}`,
        location,
      );
    }
    if (unique.size === 0) return null;
    if (unique.size > 1) {
      const first = unique.values().next().value!;
      return { ...first, ambiguous: true };
    }
    return unique.values().next().value!;
  }

  prune(nowMs: number, retentionMs: number): { dropped: number; threads: number } {
    const cutoff = nowMs - retentionMs;
    const stale = this.db
      .query("SELECT id FROM threads WHERE COALESCE(last_msg_at, created_at) < ?")
      .all(cutoff) as Array<{ id: number }>;
    for (const row of stale) {
      this.db.query("DELETE FROM threads WHERE id = ?").run(row.id);
    }
    return { dropped: stale.length, threads: stale.length };
  }
}
