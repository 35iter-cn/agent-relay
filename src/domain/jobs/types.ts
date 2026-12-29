import type { RoundLoop } from "../loops/types.ts";

export type JobKind = "conversation" | "scheduled" | "wake" | "loop";

export type JobStatus =
  | "scheduled"
  | "queued"
  | "running"
  | "retrying"
  | "answered"
  | "done"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface InboundAttachment {
  path?: string;
  name?: string | null;
  mime?: string;
  kind?: string;
  size?: number;
}

export interface Inbound {
  text: string;
  rootText: string;
  channel: string | null;
  authorId: string | null;
  authorUsername: string | null;
  authorType: string | null;
  authorBotId: string | null;
  mentioned: string[];
  dedupeId: string;
  name: string | null;
  promptFile: string | null;
  messageId: string | null;
  thread: string | null;
  replyTo: string | null;
  boundKey: string | null;
  channelPost: string | null;
  attachments: InboundAttachment[];
  botId: string | null;
}

export interface JobPart {
  i: number;
  messageId: string | null;
  hash?: string;
  sentAt?: string;
  located?: boolean;
  kind?: string;
  uncertainSince?: number;
}

export interface JobLease {
  pid?: number | null;
  startTicks?: string | null;
  startedAt?: number | null;
  poolId?: string | null;
  sessionId?: string | null;
  instanceId?: string | null;
}

export interface MediaFile {
  path: string;
  name: string;
  mime: string;
  size: number;
  mtimeMs: number;
}

export interface MediaPayload {
  text: string;
  files: MediaFile[];
  invalid: string[];
}

export interface Job {
  id: string;
  key: string;
  session: string | null;
  noticeId: string | null;
  status: JobStatus;
  emptyRetryAt: string | null;
  inbound: Inbound;
  kind: JobKind;
  chain: number;
  dueAt: string | null;
  expiresAt: string | null;
  answer: string | null | undefined;
  parts: JobPart[];
  progress: unknown;
  lease: JobLease | null;
  noticeSent: boolean;
  retriedBy: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  error: string | null;
}

export interface ReplyContext {
  jobId: string;
  key: string;
  channel: string | null;
  messageId: string | null;
  thread: string | null;
  channelPost: string | null;
  replyTo: string | null;
  progress: unknown;
  text: string;
  rootText: string;
  botId: string | null;
}

export interface JobInboundInput extends Partial<Inbound> {
  text: string;
  dedupeId: string;
  key?: string;
  session?: string | null;
  noticeId?: string | null;
  kind?: JobKind;
  chain?: number;
  dueAt?: string | null;
  lateMs?: number | null;
  expiresAt?: string | null;
}

export type InboundRecord = Inbound;
export type JobInboundRecord = Inbound & {
  key: string;
  session: string | null;
  noticeId: string | null;
  kind?: JobKind;
};
export type JobInbound = Inbound & {
  key?: string | null;
  session?: string | null;
  noticeId?: string | null;
};

export interface JobReceipt {
  channel: string | null;
  messageId: string | null;
  at?: string | null;
  name?: string | null;
  botId?: string | null;
}
export interface JobSteer {
  ts: number | string;
  messageId: string | null;
  at: string | null;
  text: string;
  chars: number;
  disposition: string;
  consumed: boolean;
  kind?: string;
}
export interface PendingSteer {
  seq: number;
  ts?: number | string;
  text: string;
  messageId: string | null;
  at?: string | null;
  chars?: number;
  disposition?: string;
  consumed?: boolean;
  kind?: string | null;
}
export interface ToolActivity {
  name?: string | null;
  startedAt?: number | null;
  declaredMs?: number | null;
  callIds?: unknown[];
  head?: unknown;
  tools?: Array<{ declaredMs?: unknown }>;
}

export interface JobActivity {
  at: number;
  open: ToolActivity | null;
}
export interface JobRecord extends Job {
  inbound: JobInbound;
  conversationId?: number | null;
  targetRoundId?: number | null;
  agentSessionId?: string | null;
  lateMs?: number | null;
  elapsedMs?: number | null;
  deliveryFailedAt?: string | null;
  deliveryError?: string | null;
  deliveryRetryAt?: string | null;
  waitFor?: string | null;
  retryAt?: string | null;
  waitLoggedAt?: string | null;
  noop?: boolean;
  ephemeral?: boolean;
  auto?: string | number | null;
  deliveryAttempts?: number;
  code?: string;
  receipts?: JobReceipt[];
  steers?: JobSteer[];
  raw?: string | null;
  cutoffAt?: string | null;
  cutoffBasis?: string | null;
  autoTerminated?: string | null;
  stallCancelled?: boolean;
  mergedInto?: string | null;
  turnStartedAt?: number | null;
  lastActivityAt?: string | null;
  askDeclines?: number;
  askDeclinedAt?: string | null;
  startedAt?: number | null;
  activity?: JobActivity | null;
  instanceId?: string;
  waitingFirstFrame?: boolean;
  turnWaitingAt?: number | null;
  stallNotifiedAt?: string | null;
  stallReason?: string | null;
  stallSilenceMs?: number | null;
  stallTool?: string | null;
  stallRunningMs?: number | null;
  loopNoticeAt?: string | null;
  loopNoticeCount?: number;
  askRestart?: boolean;
  loopParkedAt?: string | null;
  parkedRoundMinutes?: number | null;
  loop?: RoundLoop | null;
  loopOutput?: string | null;
  loopRoundStatus?: string | null;
  promptFile?: string | null;
  rootText?: string;
  botId?: string | null;
  text?: string;
  channelPost?: string | null;
  boundKey?: string | null;
}
