import type { BotConfig } from "../infra/config/types.ts";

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

export interface SelfContext {
  channel: string | null;
  thread: string | null;
  replyTo: string | null;
  boundKey: string;
  botId: string | null;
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
  turnId?: string;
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

export interface ChatPlatform {
  name: string;
  surface?: string;
  bootNotice?: boolean;
  bots: Record<string, BotConfig>;
  chunkLimit: number;
  maxWorkers: number;
  piBin: string;
  sessionFor(thread: string, botId?: string | null): string;
  selfContext(key: string): SelfContext;
  resolveThread(key: string): string | null;
  workspaceFor(botId: string): string;
  identityFor(botId: string): string | null;
  reply(ctx: ReplyTarget, text: string): Promise<ReplyResult>;
  postMedia(ctx: ReplyTarget, files?: MediaFile[]): Promise<MediaResult>;
  locateReply(ctx: ReplyTarget, opts?: { text?: string; since?: number }): Promise<string | null>;
  edit(ctx: ReplyTarget, messageId: string | null, text: string): Promise<boolean>;
  onProgress(ctx: ReplyTarget): Promise<ProgressMark | null>;
  onProgressDone(ctx: ReplyTarget): Promise<void>;
  prune(): Promise<void> | void;
  postNotice(
    text: string,
    opts?: {
      channel?: string | null;
      group?: string;
      botId?: string | null;
      thread?: string | null;
    },
  ): Promise<NoticeResult>;
  start(handlers: {
    onMessage: (msg: InboundDelivery) => Promise<void>;
    onSessionStopped?: (stop: SessionStop) => Promise<void> | void;
    onReady?: () => void;
  }): Promise<void>;
}
