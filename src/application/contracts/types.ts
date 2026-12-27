import type { ToolActivity } from "../../domain/jobs/types.ts";

export interface ConvStateLike {
  convs?: Record<string, { channel?: string | null } | null | undefined> | null;
}

export interface RowAddress {
  conversationId?: number | null;
  loopRoundId?: number | null;
}

export interface ParsedRoundKey {
  loopId: string;
  round: number;
}

export interface AttachmentFile {
  path?: string;
  mime?: string | null;
  kind?: string | null;
}

export interface ExpandedAttachments {
  text: string;
  images: Array<{ type: string; data: string; mimeType: string; path: string }>;
}

export interface ConversationRow {
  id: number;
  thread_id: number;
  bot_id: string;
  agent_session_id?: string | null;
  reset_pending?: number | null;
  soul_id?: number | null;
}

export interface RoundRow {
  id: number;
  loop_id: string;
  round: number;
  agent_session_id?: string | null;
  harness_session_file?: string | null;
  thread_id?: number | null;
  started_at?: number | null;
  job_id?: string | null;
}

export interface SoulRow {
  id: number;
  name: string;
  content: string;
  created_by?: string | null;
  created_at?: string | null;
  updated_at: number;
}

export interface SavedSoul {
  id: number;
  created: boolean;
  changed: boolean;
}

export interface CommandFile {
  at?: string;
  op?: string;
  conversationId?: number | null;
  targetRoundId?: number | null;
  terminal?: boolean;
  id?: string;
  job?: string;
  key?: string | null;
  name?: string;
  text?: string;
  prompt?: string;
  head?: string;
  channel?: string | null;
  group?: string;
  thread?: string | null;
  cron?: string | null;
  title?: string | null;
  content?: string;
  state?: string;
  botId?: string | null;
  createdBy?: string | null;
  wait?: string;
  waitMs?: number;
  reason?: string;
  by?: string;
  scheduledOnly?: boolean;
  dueAt?: string | null;
  join?: boolean;
  graceMs?: number;
}

export interface LoopPrompt {
  text?: string;
  error?: string;
}

export interface NoticeTarget {
  refused?: string;
  channel?: string | null;
  group?: string;
}

export interface SessionSignal {
  ok?: boolean;
  open?: ToolActivity | null;
  lastEntryAt?: number | null;
}
