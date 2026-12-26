export interface Notice {
  id: string;
  platform: string;
  messageId: string | null;
  sentAt: string;
  code?: string;
  botId?: string | null;
  text: string;
  prompt: string;
  boundConversationId?: number | null;
}

export interface NoticeEmitInput {
  head?: string;
  text?: string;
  prompt?: string;
  channel?: string | null;
  group?: string;
  botId?: string | null;
  thread?: string | null;
  at?: number | null;
}

export type NoticeMap = Record<string, Notice>;
