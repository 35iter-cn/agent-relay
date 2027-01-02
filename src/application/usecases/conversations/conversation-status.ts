import type { ConversationService } from "./service.ts";
import type { SoulCatalog } from "../souls/catalog.ts";

export class ConversationStatus {
  constructor(
    private readonly conversations: ConversationService,
    private readonly soulCatalog: SoulCatalog,
  ) {}

  execute(conversationId: number) {
    const conversation = this.conversations.byId(conversationId);
    if (!conversation) return { ok: false, refused: "unknown-conversation" };
    const soul = this.soulCatalog.forConversation(conversationId);
    return {
      ok: true,
      conversation: conversationId,
      agent_session_id: conversation.agentSessionId,
      reset_pending: conversation.state.resetPending,
      soul: soul?.name ?? null,
      thread: conversation.state.threadTs,
      channel: conversation.state.channel,
      bot_id: conversation.botId,
    };
  }
}
