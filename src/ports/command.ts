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

export interface CommandSoul {
  op: string;
  name?: string;
  content?: string;
}

export interface CommandConversation {
  op: string;
  id?: string;
}

export interface CommandLoop {
  op: string;
  id?: string;
  title?: string;
  cron?: string;
  state?: string;
  prompt?: string;
}

export type Command =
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
  | CommandRedeliver
  | CommandSoul
  | CommandConversation
  | CommandLoop;

export interface CommandResult {
  ok: boolean;
  refused?: string;
  [key: string]: unknown;
}