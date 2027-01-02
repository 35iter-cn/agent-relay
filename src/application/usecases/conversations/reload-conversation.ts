import type { ConversationService } from "./service.ts";

export class ReloadConversation {
  constructor(
    private readonly conversations: ConversationService,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  execute(conversationId: number) {
    const ok = this.conversations.requestReset(conversationId, "reload");
    this.appendLog({ event: "conversation-reload", conversation: conversationId });
    return ok
      ? { ok: true, conversation: conversationId, takesEffect: "next-message" }
      : { ok: false, refused: "unknown-conversation" };
  }
}
