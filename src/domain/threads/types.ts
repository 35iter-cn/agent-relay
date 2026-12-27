export interface DeliveryContext {
  channel?: string | null;
  replyTo?: string | null;
  messageId?: string | null;
  thread?: string | null;
  botId?: string | null;
  authorId?: string | null;
  channelPost?: string | null;
}

export interface ConversationRecord {
  key: string;
  conversationId?: number | null;
  threadId?: number | null;
  loopRoundId?: number | null;
  loopId?: string;
  round?: number;
  botId?: string | null;
  session: string;
  rootText?: string | null;
  lastMsgTs?: string | null;
  messageId?: string | null;
  activeJob?: string | null;
  channel?: string | null;
  harnessSessionId?: string | null;
  harnessSessionFile?: string | null;
  deliveryCtx?: DeliveryContext | null;
  noticeId?: string | null;
  resetReason?: string | null;
  resetSession?: unknown;
}
