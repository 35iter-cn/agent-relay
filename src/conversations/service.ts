import type { SqliteDb } from "../storage.ts";
import { Conversation } from "./model.ts";
import { ConversationStore } from "./store.ts";

export interface ThreadInbound {
  channel: string;
  threadTs: string;
  botId: string;
  rootText?: string | null;
  rootMessageId?: string | null;
  origin?: "user" | "notice" | "loop_result";
}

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

export class ConversationService {
  readonly store: ConversationStore;

  constructor(
    private readonly db: SqliteDb,
    private readonly now: () => number,
  ) {
    this.store = new ConversationStore(db);
  }

  ensure(input: ThreadInbound): Conversation {
    const at = this.now();
    const threadId = this.store.ensureThread({
      threadTs: input.threadTs,
      channel: input.channel,
      origin: input.origin ?? "user",
      rootText: input.rootText ?? null,
      rootMessageId: input.rootMessageId ?? input.threadTs,
      now: at,
    });
    const existing = this.store.byThread(input.threadTs, input.botId);
    if (existing) {
      const state = existing.state;
      existing.touchThread(input.rootText ?? null, input.rootMessageId ?? null, at);
      this.store.touchThread(threadId, at, input.rootText ?? null, input.rootMessageId ?? null);
      this.store.save(state);
      return existing;
    }
    this.store.touchThread(threadId, at, input.rootText ?? null, input.rootMessageId ?? null);
    const created = this.store.insert(threadId, input.botId, at);
    if (input.rootText) created.state.rootText = input.rootText;
    return created;
  }

  byThread(threadTs: string, botId: string): Conversation | null {
    return this.store.byThread(threadTs, botId);
  }

  byId(id: number): Conversation | null {
    return this.store.byId(id);
  }

  scheduleTarget(id: number): {
    channel: string;
    threadTs: string;
    rootText: string | null;
    rootMessageId: string | null;
    botId: string;
  } | null {
    const conversation = this.store.byId(id);
    if (!conversation) return null;
    return {
      channel: conversation.state.channel,
      threadTs: conversation.state.threadTs,
      rootText: conversation.state.rootText,
      rootMessageId: conversation.state.rootMessageId,
      botId: conversation.botId,
    };
  }

  list(): Conversation[] {
    return this.store.list();
  }

  adoptSession(conversationId: number, sessionId: string | null): void {
    const at = this.now();
    const conversation = this.store.byId(conversationId);
    if (!conversation) return;
    this.store.save(conversation.adoptSession(sessionId, at));
  }

  recordHarnessSession(input: {
    conversationId?: number | null;
    turnId?: string | null;
    sessionId: string;
  }): boolean {
    const sessionId = String(input.sessionId ?? "").trim();
    if (!sessionId) return false;
    let changed = false;
    if (input.turnId) {
      const result = this.db
        .query("UPDATE turns SET agent_session_id = ? WHERE id = ?")
        .run(sessionId, input.turnId);
      changed = result.changes > 0;
    }
    if (input.conversationId) {
      const conversation = this.store.byId(input.conversationId);
      if (conversation && conversation.agentSessionId !== sessionId) {
        this.store.save(conversation.adoptSession(sessionId, this.now()));
        changed = true;
      }
    }
    return changed;
  }

  requestReset(conversationId: number, reason: string): boolean {
    const conversation = this.store.byId(conversationId);
    if (!conversation) return false;
    const at = this.now();
    this.store.save(conversation.requestReset(reason, at));
    this.store.blankAgentSessions(conversationId);
    return true;
  }

  clearReset(conversationId: number): void {
    const conversation = this.store.byId(conversationId);
    if (!conversation) return;
    this.store.save(conversation.clearReset(this.now()));
  }

  setActiveTurn(conversationId: number, turnId: string | null): void {
    const conversation = this.store.byId(conversationId);
    if (!conversation) return;
    const at = this.now();
    if (conversation.activeTurnId === turnId) return;
    this.store.save(conversation.setActiveTurn(turnId, at));
  }

  bindSoul(conversationId: number, soulId: number | null): boolean {
    const conversation = this.store.byId(conversationId);
    if (!conversation) return false;
    const at = this.now();
    const state = conversation.bindSoul(soulId, at);
    state.resetPending = true;
    this.store.save(state);
    this.store.blankAgentSessions(conversationId);
    return true;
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
    return this.store.prune(nowMs, retentionMs);
  }
}
