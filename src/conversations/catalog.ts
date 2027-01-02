import type { ConversationStore } from "./store.ts";
import type { Conversation } from "./model.ts";
import type { SqliteDb } from "../infra/sqlite/types.ts";

export interface HarnessSessionLocation {
  conversationId: number | null;
  loopRoundId: number | null;
  loopId: string | null;
  round: number | null;
  channel: string;
  thread: string;
  botId: string;
  ambiguous: boolean;
}

export class ConversationCatalog {
  constructor(
    private readonly conversationStore: ConversationStore,
    private readonly db: SqliteDb,
  ) {}

  byThread(threadTs: string, botId: string): Conversation | null {
    return this.conversationStore.byThread(threadTs, botId);
  }

  byId(id: number): Conversation | null {
    return this.conversationStore.byId(id);
  }

  list(): Conversation[] {
    return this.conversationStore.list();
  }

  scheduleTarget(id: number): {
    channel: string;
    threadTs: string;
    rootText: string | null;
    rootMessageId: string | null;
    botId: string;
  } | null {
    const conversation = this.conversationStore.byId(id);
    if (!conversation) return null;
    return {
      channel: conversation.state.channel,
      threadTs: conversation.state.threadTs,
      rootText: conversation.state.rootText,
      rootMessageId: conversation.state.rootMessageId,
      botId: conversation.botId,
    };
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
    return this.conversationStore.prune(nowMs, retentionMs);
  }
}
