export interface MediaFile {
  path: string;
  name: string;
  mime: string;
  size: number;
  mtimeMs: number;
}

export interface InboundAttachment {
  path?: string;
  name?: string | null;
  mime?: string;
  kind?: string;
  size?: number;
}

export interface ReplyResult {
  messageId: string | null;
  channel?: string | null;
}

export interface MediaResult {
  messageId: null;
  degraded: boolean;
}

export interface ProgressMark {
  mode: string;
  messageId: string | null;
  name: string | null;
}

export interface SessionStop {
  channel: string;
  thread: string;
  botId: string;
  user?: string | null;
}

export interface NoticeResult {
  messageId: string | null;
  channel: string;
}

export interface InboundDelivery {
  key: string;
  thread: string;
  session: string;
  botId: string;
  dedupeId: string;
  messageId: string | null;
  authorId: string | null;
  authorBotId: string | null;
  authorUsername: string | null;
  authorType: string | null;
  relayed: boolean;
  mentioned: string[];
  text: string;
  channel: string | null;
  rootText: string;
  replyTo: string | null;
  replyIds: string[];
  attachments: InboundAttachment[];
}

export interface ReplyTarget {
  key?: string;
  turnId?: string | null;
  channel?: string | null;
  messageId?: string | null;
  thread?: string | null;
  channelPost?: string | null;
  replyTo?: string | null;
  botId?: string | null;
  progress?: unknown;
  text?: string;
  rootText?: string;
}
