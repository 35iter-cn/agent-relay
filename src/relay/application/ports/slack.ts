import type { BotConfig, RelayConfig } from "../../../infra/config/types.ts";
import type {
  MediaFile,
  MediaResult,
  NoticeResult,
  ProgressMark,
  ReplyResult,
  ReplyTarget,
} from "../../../shared/messaging.ts";

export const SLACK_CHUNK_LIMIT = 8000;

export interface SlackRenderedMessagePart {
  text: string;
  blocks: unknown[];
  hash?: string;
}

export interface SlackWorkspace {
  readonly name: string;
  readonly surface: string;
  readonly maxWorkers: number;
  readonly bots: Record<string, BotConfig>;
  readonly primaryId: string | null;
  readonly defaultChannel: string | null;
  readonly piBin: string;
  readonly relayConfig: RelayConfig;
  identityFor(botId: string | null | undefined): string | null;
  workspaceFor(botId: string | null | undefined): string;
}

export interface ComposeSlackReply {
  parts(text: unknown): SlackRenderedMessagePart[];
}

export interface DeliverSlackReply {
  execute(ctx: ReplyTarget, part: SlackRenderedMessagePart): Promise<ReplyResult>;
  sendText(ctx: ReplyTarget, text: string): Promise<ReplyResult>;
}

export interface EditSlackMessage {
  execute(
    ctx: ReplyTarget,
    messageId: string | null,
    part: SlackRenderedMessagePart,
  ): Promise<boolean>;
}

export interface LocateSlackReply {
  execute(ctx: ReplyTarget, opts?: { text?: string; since?: number }): Promise<string | null>;
}

export interface UploadSlackMedia {
  execute(ctx: ReplyTarget, files?: MediaFile[]): Promise<MediaResult>;
}

export interface SendSlackNotice {
  execute(
    text: string,
    opts?: {
      channel?: string | null;
      group?: string;
      botId?: string | null;
      thread?: string | null;
    },
  ): Promise<NoticeResult>;
}

export interface PruneSlackUploads {
  execute(): Promise<void> | void;
}

export interface StartTurnStatus {
  execute(ctx: ReplyTarget): Promise<ProgressMark | null>;
}

export interface FinishTurnStatus {
  execute(ctx: ReplyTarget): Promise<void>;
}
