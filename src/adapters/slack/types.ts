import type { BotConfig } from "../../application/contracts/config.ts";

export interface SlackFile {
  id?: string;
  name?: string;
  mimetype?: string;
  size?: number;
  mode?: string;
  url_private?: string;
  url_private_download?: string;
  permalink?: string;
}

export interface SlackMessage {
  ts?: string;
  text?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  thread_ts?: string;
  files?: unknown[];
  blocks?: unknown[];
}

export interface SlackEvent {
  type?: string;
  subtype?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  channel?: string;
  channel_type?: string;
  ts?: string;
  thread_ts?: string;
  event_id?: string;
  event_ts?: string;
  client_msg_id?: string;
  files?: unknown[];
  blocks?: unknown[];
}

export interface SlackApiResult {
  ok?: boolean;
  error?: string;
  ts?: string;
  channel?: string;
  bot_id?: string;
  team?: string;
  team_id?: string;
  url?: string;
  messages?: SlackMessage[];
  members?: unknown[];
  file?: SlackFile;
  upload_url?: string;
  file_id?: string;
  response_metadata?: { next_cursor?: string };
}

export type SlackApiFn = (
  method: string,
  params: Record<string, unknown>,
) => Promise<SlackApiResult>;

export interface SlackResponseLike {
  ok?: boolean;
  status?: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type SlackFetch = (url: string, init?: RequestInit) => Promise<SlackResponseLike>;

export interface SlackUploaderCtx {
  channel?: string | null;
  replyTo?: string | null;
  messageId?: string | null;
}

export interface SlackContext {
  channel?: string | null;
  messageId?: string | null;
  replyTo?: string | null;
  thread?: string | null;
  botId?: string | null;
  key?: string;
  receipt?: unknown;
  progress?: unknown;
}

export interface SlackReplyReceipt {
  messageId?: string | null;
  name?: string | null;
  channel?: string | null;
  botId?: string | null;
}

export interface SlackProgress {
  mode?: string;
  messageId?: string | null;
  name?: string | null;
}

export interface SlackBotIdentity {
  botUser?: string | null;
  botId?: string | null;
}

export type SlackBotCatalog = Record<string, BotConfig> | Map<string, BotConfig>;

export interface SlackEnvelope {
  envelope_id?: string;
  type?: string;
  reason?: string;
  payload?: { event?: SlackEvent };
  debug_info?: { approximate_connection_time?: number };
  num_connections?: number;
}
