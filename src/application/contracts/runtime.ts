import type { MediaPayload, JobInboundInput, JobRecord } from "../../domain/jobs/types.ts";
import type { Notice } from "../../domain/notices/types.ts";
import type { RoundLoop } from "../../domain/loops/types.ts";
import type { ConversationRecord } from "../../domain/threads/types.ts";

export interface JobLike {
  id?: string;
  key?: string;
  loop?: RoundLoop | null;
  inbound?: { botId?: string | null } | null;
}
export type JobCallback = (job: JobLike | null | undefined) => string;
export type JobVoidCallback = (job: JobRecord) => void | Promise<unknown>;
export type BoolCallback = (entry: ConversationRecord | null | undefined) => boolean;

export type {
  InboundRecord,
  JobInboundRecord,
  JobInbound,
  JobReceipt,
  JobSteer,
  ToolActivity,
  JobActivity,
  JobRecord,
  PendingSteer,
} from "../../domain/jobs/types.ts";
export type { RoundLoop, LoopRecord } from "../../domain/loops/types.ts";
export type {
  JobStore,
  ConversationStore,
  LoopStore,
  BootNoticeRecord,
  MetaStore,
  SeenStore,
  NoticeRecord,
  NoticeRepositoryPort,
  RestartRepoOps,
} from "./persistence.ts";

export type SpawnFn = (...args: never[]) => unknown;
export interface WorkerFactoryOptions {
  bin?: string;
  session?: unknown;
  cwd?: string;
  env?: Record<string, string>;
  log?: (level: string, ...args: unknown[]) => void;
  deps?: Record<string, unknown>;
  handshakeMs?: number;
  args?: string[] | null;
  defaultArgs?: string[];
  resumeSessionId?: string | null;
  idleMs?: number;
  startupMs?: number;
  now?: () => number;
  poolId?: string | null;
  promptCompleteMethods?: string[];
  handshake?: (api: unknown) => Promise<unknown>;
  maxSessions?: number;
  maxAgeMs?: number;
  kind?: string;
}

export type WorkerFactory = (options: WorkerFactoryOptions) => WorkerHandle;
export interface RuntimeDeps {
  workerFactory?: WorkerFactory;
  workerFactoryForKind?: (options: { kind: string }) => WorkerFactory;
  fetch?: (...args: unknown[]) => Promise<unknown>;
}
export interface WorkerStateSnapshot {
  isStreaming?: boolean;
  pendingMessageCount?: number;
  sessionId?: string | null;
  sessionFile?: string | null;
  messageCount?: number;
  poolId?: string | null;
  pid?: number | null;
  slots?: number;
}
export interface WorkerExit {
  code: number | null;
  signal: string | null;
}
export interface WorkerPromptInput {
  text: string;
  images?: Array<{ type?: string; data: string; mimeType: string; path?: string }>;
}

export interface WorkerHandle {
  readonly mode?: string;
  readonly kind?: string;
  readonly pid?: number | null;
  readonly poolId?: string | null;
  readonly acpSessionId?: string | null;
  readonly steerMode?: "native" | "none";
  exited: () => boolean | WorkerExit | null;
  state: (opts?: { timeoutMs?: number }) => Promise<WorkerStateSnapshot | null>;
  prompt: (input: WorkerPromptInput) => Promise<string>;
  steer: (input: WorkerPromptInput) => Promise<string | null>;
  abort: (opts?: { timeoutMs?: number }) => Promise<unknown>;
  kill: (signal: string) => boolean | void;
  stderrTail: (limit?: number) => string;
  onEvent: (listener: (record: InteractionRecord) => void) => () => void;
  onExit: (listener: (exited: WorkerExit) => void) => () => void;
  waitSettled?: (timeoutMs?: number) => Promise<boolean>;
  hasOtherRunning?: () => boolean;
  close: () => Promise<void>;
  setWakeBusy?: (busy: boolean) => void;
  command?: (type: string) => Promise<unknown>;
}
export interface ProbeResult {
  kind: string;
  pending: number;
}
export interface TurnOutcome {
  handled?: boolean;
  exit?: boolean;
  code?: number | null;
  signal?: string | null;
  aborted?: boolean;
  stopReason?: string | null;
}

export interface InteractionRecord {
  sessionId?: string | null;
  method?: string | null;
  toolCallId?: string | null;
  declinedWith?: string | null;
  type?: string;
  stopReason?: string | null;
  via?: string | null;
  promptId?: string | null;
  chars?: number;
  aborted?: boolean;
  toolName?: string | null;
  args?: unknown;
  message?: MessageRecord | null;
  tool?: { status?: string; toolCall?: { status?: string } } | null;
}

export interface MessageRecord {
  role?: string;
  content?: MessagePart[];
  stopReason?: string | null;
}

export interface MessagePart {
  type?: string;
  text?: string;
}

export interface DeliverySegment {
  index: number;
  text: string;
  stopReason: string | null;
}
export interface TurnRunRecord {
  text: string;
  stopReason: string | null;
  segments: DeliverySegment[];
  undelivered: string[];
  sending: Promise<void>;
  index: number;
}
export interface RoundState {
  loop: RoundLoop | null;
  posted: boolean;
  sent: boolean;
  primaryMessageId: string | null;
  primaryChannel: string | null;
}
import type { TimerHandle } from "./clock.ts";

export type { TimerHandle };
export type SyntheticBuffer = {
  text?: string;
  timer?: TimerHandle | null;
  openTool?: boolean;
  jobId?: string | null;
  deadline?: number;
  run?: TurnRunRecord;
};
export type SessionDelivery = { worker: WorkerHandle; off: () => void };
export type LatestJobLookup = (key: string) => JobRecord | null;
export interface KeyBusy {
  (key: string, job?: JobRecord | null): boolean;
}
export type TurnInbound = JobInboundInput & {
  key: string;
  replyIds?: string[];
  relayed?: boolean;
  botId?: string | null;
};
export type AcceptJobFn = (
  inbound: TurnInbound,
  opts?: { notice?: Notice | null },
  overrides?: Record<string, unknown>,
) => JobRecord;
export type InterruptFn = (
  job: JobRecord,
  opts?: { notice?: boolean },
) => Promise<unknown> | unknown;
export type GuardBacklogFn = (job: JobRecord) => boolean;
export type DropReceiptsFn = (job: JobRecord) => Promise<unknown> | void;

export interface DeliveryOps {
  deliver(job: JobRecord): Promise<unknown>;
  deliverAndRoute(job: JobRecord): Promise<unknown>;
  mediaFor(job: JobRecord): MediaPayload | null;
}
export interface RestartOps {
  closeRestartSlot(): Promise<unknown>;
}
export interface ScheduleOps {
  migrateScheduledPrompts(): void;
  loopBusy(id: string): boolean;
  purgeLoopEverywhere(id: string): void;
}
export interface StopOps {
  interrupt(job: JobRecord, opts?: { notice?: boolean }): Promise<unknown> | unknown;
  reapWorker(pid: unknown): Promise<unknown>;
  spawnSuccessor(job: JobRecord, key: string, raw: string): JobRecord;
}
export interface TurnOps {
  dropReceipts(job: JobRecord): Promise<unknown>;
  drainInbox(): void;
}
export type { RestartRecord } from "../../domain/restart/types.ts";
