/** The platform surface the kernel drives. The adapter is the only place that knows Slack. */

import type { BotConfig } from "./config.ts";
import type { MediaFile, ReplyContext } from "../../domain/jobs/types.ts";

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

export interface Receipt {
  messageId: string;
  name: string;
  channel: string | null;
  botId?: string | null;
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

import type { InboundAttachment } from "../../domain/jobs/types.ts";

export interface InboundDelivery {
  key: string;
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

export type ReplyTarget = Partial<ReplyContext> & { key: string; receipt?: unknown };

export interface PlatformAdapter {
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
  addReceipt(ctx: ReplyTarget): Promise<Receipt | null>;
  removeReceipt(ctx: ReplyTarget): Promise<void>;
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
    onReady?: () => void;
  }): Promise<void>;
}
