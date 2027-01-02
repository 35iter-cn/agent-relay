import type { ConversationRepository } from "../../ports/conversations.ts";
import type { Conversation } from "../../../domain/conversations/model.ts";

export class ConversationCatalog {
  constructor(private readonly conversationStore: ConversationRepository) {}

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

  locateHarnessSession(sessionId: string) {
    return this.conversationStore.locateHarnessSession(sessionId);
  }

  prune(nowMs: number, retentionMs: number): { dropped: number; threads: number } {
    return this.conversationStore.prune(nowMs, retentionMs);
  }
}
