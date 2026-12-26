import type { Notice as NoticeShape } from "./types.ts";

export class Notice<T extends NoticeShape = NoticeShape> {
  constructor(readonly record: T) {}

  markPosted({ messageId, channel }: { messageId: string | null; channel?: string | null }): T {
    this.record.messageId = messageId;
    if (channel !== undefined)
      (this.record as unknown as { channel?: string | null }).channel = channel;
    return this.record;
  }

  bindConversation(conversationId: number | null): T {
    this.record.boundConversationId = conversationId;
    return this.record;
  }
}
