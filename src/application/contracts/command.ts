import type { RestartRecord } from "./runtime.ts";

export interface CommandEmit {
  op: "emit";
  head?: string;
  text?: string;
  prompt?: string;
  channel?: string | null;
  group?: string;
  thread?: string | null;
  at?: string;
}

export interface CommandSchedule {
  op: "schedule";
  key?: string;
  name?: string;
  prompt?: string;
  dueAt?: string;
  join?: boolean;
  graceMs?: number;
  conversationId?: number | null;
  targetRoundId?: number | null;
  identitySource?: string | null;
}

export interface CommandLoopList {
  op: "loop-list";
}

export interface CommandListJobs {
  op: "list-jobs";
  scheduledOnly?: boolean;
  key?: string | null;
}

export interface CommandCancelSchedule {
  op: "cancel-schedule";
  name?: string;
  key?: string;
}

export interface CommandCancelJob {
  op: "cancel-job";
  job?: string;
}

export interface CommandRestartJob {
  op: "restart-job";
  job?: string;
  text?: string;
}

export interface CommandRestart {
  op: "restart";
  wait?: string;
  waitMs?: number;
  reason?: string;
  by?: string;
}

export interface CommandRestartCancel {
  op: "restart-cancel";
  by?: string;
}

export interface CommandRestartStatus {
  op: "restart-status";
}

export interface CommandStop {
  op: "stop";
}

export interface CommandRedeliver {
  op: "redeliver";
  job?: string;
  key?: string;
}

export type SoulCommandOp =
  | "soul-set"
  | "soul-list"
  | "soul-show"
  | "soul-delete"
  | "soul-load"
  | "soul-unload";

export interface CommandSoul {
  op: SoulCommandOp;
  name?: string;
  content?: string;
  conversationId?: number | null;
  terminal?: boolean;
}

export type ConversationCommandOp = "conversation-status" | "conversation-reload";

export interface CommandConversation {
  op: ConversationCommandOp;
  conversationId?: number;
}

export type LoopCommandOp =
  | "loop-create"
  | "loop-run"
  | "loop-delete"
  | "loop-state"
  | "loop-update";

export interface CommandLoop {
  op: LoopCommandOp;
  id?: string;
  title?: string;
  cron?: string;
  state?: string;
  prompt?: string;
  botId?: string;
  createdBy?: string;
}

export type CommandExact =
  | CommandEmit
  | CommandSchedule
  | CommandLoopList
  | CommandListJobs
  | CommandCancelSchedule
  | CommandCancelJob
  | CommandRestartJob
  | CommandRestart
  | CommandRestartCancel
  | CommandRestartStatus
  | CommandStop
  | CommandRedeliver;

export type CommandExactOp = CommandExact["op"];

export type CommandPrefix = "soul-" | "conversation-" | "loop-";

export type Command = CommandExact | CommandSoul | CommandConversation | CommandLoop;

export interface CommandResult {
  ok: boolean;
  refused?: string;
  op?: string;
  outcome?: string | null;
  job?: string | null;
  next?: string;
  key?: string;
  id?: string | null;
  name?: string;
  content?: string;
  created?: boolean;
  changed?: boolean;
  reload?: number[];
  rows?: unknown[];
  loops?: Record<string, unknown>;
  conversations?: number[];
  reset?: boolean;
  reset_pending?: boolean;
  agent_session_id?: string | null;
  soul?: string | null;
  session?: string | null;
  takesEffect?: string;
  conversation?: number | null;
  deleted?: boolean;
  state?: string;
  request?: number;
  restart?: RestartRecord | null;
  superseded?: number | null;
  status?: string;
  active?: number;
  queued?: number;
  deadlineAt?: string | null;
}
