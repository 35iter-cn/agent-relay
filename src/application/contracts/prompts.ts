import type { PlatformAdapter } from "./messaging.ts";
import type { Notice } from "../../domain/notices/types.ts";

export interface PromptInbound {
  text?: string;
  rootText?: string;
  channel?: string | null;
  authorId?: string | null;
  authorUsername?: string | null;
  authorType?: string | null;
  authorBotId?: string | null;
  mentioned?: string[];
  dedupeId?: string;
  name?: string | null;
  promptFile?: string | null;
  messageId?: string | null;
  thread?: string | null;
  replyTo?: string | null;
  boundKey?: string | null;
  channelPost?: string | null;
  attachments?: unknown[];
  botId?: string | null;
  key?: string;
  session?: string | null;
  noticeId?: string | null;
}

export interface PromptLoop {
  id?: string;
  title?: string | null;
  round?: number;
  last?: string;
  promptFile?: string;
  trigger?: string;
}

export interface PromptSoul {
  name?: string;
  content?: string;
}

export interface PromptReload {
  reason?: string;
  previous?: unknown;
}

export type PromptValues = {
  platform?: string;
  cli?: string;
  config_dir?: string;
  surface?: string;
  self_username?: string;
  self_user_id?: string;
  username?: string;
  user_id?: string;
  user_type?: string;
  channel?: string;
  thread?: string;
  workspace?: string;
  notice_id?: string;
  loop_label?: string;
  loop_round?: string;
  loop_last?: string;
  loop_prompt_file?: string;
  soul_name?: string;
  soul_content?: unknown;
  reload_reason?: unknown;
  prompts_dir?: string;
  key?: string;
  thread_read?: string;
  message_ts?: unknown;
  text?: unknown;
  attachments?: unknown;
  task_kind?: string;
  schedule_name?: string;
  schedule_at?: string;
  schedule_late_seconds?: string;
  schedule_ts?: string;
  brief?: string;
};

export interface PromptArgs {
  adapter: PlatformAdapter;
  inbound: PromptInbound;
  notice?: Notice | null;
  loop?: PromptLoop | null;
  soul?: PromptSoul | null;
  extra?: Record<string, unknown> | null;
  reload?: PromptReload | null;
}

export interface ScheduledPromptArgs extends PromptArgs {
  task_kind?: string;
  schedule_name?: string;
  schedule_at?: string;
  schedule_late_seconds?: string;
  schedule_ts?: string;
  brief?: string;
  full?: boolean;
}

export interface PromptLibrary {
  read(name: string): string;
  message(name: string): string;
  compose(args: PromptArgs & { entry?: string }): string;
  turnMessage(args: { adapter: PlatformAdapter; inbound: PromptInbound }): string;
  steerMessage(args: { adapter: PlatformAdapter; inbound: PromptInbound }): string;
  scheduled(args: ScheduledPromptArgs): string;
  scheduledSteer(args: ScheduledPromptArgs): string;
  restartPrompt(): string;
  conversation(args: PromptArgs): string;
  noticeReply(args: PromptArgs): string;
  loopRound(args: PromptArgs): string;
}
