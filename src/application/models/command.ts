export interface CommandEmit {
  op: "emit";
  head?: string;
  text?: string;
  prompt?: string;
  channel?: string;
  group?: string;
  thread?: string;
  at?: string;
}

export interface CommandSchedule {
  op: "schedule";
  key?: string;
  cron?: string;
  name?: string;
  text?: string;
  botId?: string;
}

export interface CommandLoopList {
  op: "loop-list";
}

export interface CommandListJobs {
  op: "list-jobs";
  scheduledOnly?: boolean;
  key?: string;
}

export interface CommandCancelSchedule {
  op: "cancel-schedule";
  name?: string;
  key?: string;
}

export interface CommandCancelJob {
  op: "cancel-job";
  id?: string;
  key?: string;
}

export interface CommandRestartJob {
  op: "restart-job";
  id?: string;
}

export interface CommandRestart {
  op: "restart";
  wait?: string;
}

export interface CommandRestartCancel {
  op: "restart-cancel";
}

export interface CommandRestartStatus {
  op: "restart-status";
}

export interface CommandStop {
  op: "stop";
}

export interface CommandRedeliver {
  op: "redeliver";
  id?: string;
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
}

export type ConversationCommandOp = "conversation-status" | "conversation-reload";

export interface CommandConversation {
  op: ConversationCommandOp;
  id?: string;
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
  [key: string]: unknown;
}
