import { Conversation } from "../../../domain/conversations/model.ts";
import type { ConversationRepository } from "../../ports/conversations.ts";
import { now } from "../../../../shared/clock.ts";

export interface ThreadInbound {
  channel: string;
  threadTs: string;
  botId: string;
  rootText?: string | null;
  rootMessageId?: string | null;
  origin?: "user" | "notice" | "loop_result";
}

export class ConversationService {
  constructor(private readonly conversationStore: ConversationRepository) {}

  ensure(input: ThreadInbound): Conversation {
    const at = now();
    const threadId = this.conversationStore.ensureThread({
      threadTs: input.threadTs,
      channel: input.channel,
      origin: input.origin ?? "user",
      rootText: input.rootText ?? null,
      rootMessageId: input.rootMessageId ?? input.threadTs,
      now: at,
    });
    const existing = this.conversationStore.byThread(input.threadTs, input.botId);
    if (existing) {
      const state = existing.state;
      existing.touchThread(input.rootText ?? null, input.rootMessageId ?? null, at);
      this.conversationStore.touchThread(
        threadId,
        at,
        input.rootText ?? null,
        input.rootMessageId ?? null,
      );
      this.conversationStore.save(state);
      return existing;
    }
    this.conversationStore.touchThread(
      threadId,
      at,
      input.rootText ?? null,
      input.rootMessageId ?? null,
    );
    const created = this.conversationStore.insert(threadId, input.botId, at);
    if (input.rootText) created.state.rootText = input.rootText;
    return created;
  }

  byThread(threadTs: string, botId: string): Conversation | null {
    return this.conversationStore.byThread(threadTs, botId);
  }

  byId(id: number): Conversation | null {
    return this.conversationStore.byId(id);
  }

  list(): Conversation[] {
    return this.conversationStore.list();
  }

  adoptSession(conversationId: number, sessionId: string | null): void {
    const at = now();
    const conversation = this.conversationStore.byId(conversationId);
    if (!conversation) return;
    this.conversationStore.save(conversation.adoptSession(sessionId, at));
  }

  requestReset(conversationId: number, reason: string): boolean {
    const conversation = this.conversationStore.byId(conversationId);
    if (!conversation) return false;
    const at = now();
    this.conversationStore.save(conversation.requestReset(reason, at));
    this.conversationStore.blankAgentSessions(conversationId);
    return true;
  }

  clearReset(conversationId: number): void {
    const conversation = this.conversationStore.byId(conversationId);
    if (!conversation) return;
    this.conversationStore.save(conversation.clearReset(now()));
  }

  blankAgentSessions(conversationId: number): void {
    this.conversationStore.blankAgentSessions(conversationId);
  }

  setActiveTurn(conversationId: number, turnId: string | null): void {
    const conversation = this.conversationStore.byId(conversationId);
    if (!conversation) return;
    const at = now();
    if (conversation.activeTurnId === turnId) return;
    this.conversationStore.save(conversation.setActiveTurn(turnId, at));
  }

  bindSoul(conversationId: number, soulId: number | null): boolean {
    const conversation = this.conversationStore.byId(conversationId);
    if (!conversation) return false;
    const at = now();
    const state = conversation.bindSoul(soulId, at);
    state.resetPending = true;
    this.conversationStore.save(state);
    this.conversationStore.blankAgentSessions(conversationId);
    return true;
  }
}
