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
  attachments: unknown[];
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
  expiresAt?: string | null;
}
