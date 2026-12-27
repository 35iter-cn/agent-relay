import type {
  MediaPayload,
  JobInboundInput,
  JobInboundRecord,
  JobRecord,
} from "../../domain/jobs/types.ts";
import type { Notice } from "../../domain/notices/types.ts";
import type { RoundLoop, LoopRecord } from "../../domain/loops/types.ts";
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
} from "../../domain/jobs/types.ts";
export type { RoundLoop, LoopRecord } from "../../domain/loops/types.ts";
export interface JobStore {
  get(id: string): JobRecord | null;
  list(): JobRecord[];
  add(job: JobRecord): JobRecord;
  save(job: JobRecord): number;
  build(
    inbound: JobInboundInput,
    nowIso: () => string,
    overrides?: Record<string, unknown>,
  ): JobRecord;
  queued(nowMs?: number): JobRecord[];
  queuedCount(): number;
  latestForKey(key: string): JobRecord | null;
  findByDedupe(key: string): JobRecord | null;
  findByName(name: string): JobRecord | null;
  delete(id: string): void;
}
export interface ConversationStore {
  get(key: string): ConversationRecord | null;
  ensure(key: string, opts?: Record<string, unknown>): ConversationRecord | null;
  save(entry: ConversationRecord): void;
  channelMap(): Record<string, { channel: string | null }>;
  prune(nowMs: number, retentionMs: number): { dropped: number; threads: number };
}
export interface LoopStore {
  get(id: string): LoopRecord | null;
  list(): LoopRecord[];
  add(loop: LoopRecord): LoopRecord | null;
  save(loop: LoopRecord): string;
  purge(loopId: string, jobIds?: string[]): void;
}
export interface BootNoticeRecord {
  bootId: string | null;
  at: string | null;
  noticeId: string | null;
}
export interface MetaStore {
  get(key: string): string | null;
  set(key: string, value: unknown): void;
  bootNotice(): BootNoticeRecord | null;
  setBootNotice(boot: BootNoticeRecord | null): void;
  addRoundStamp(atMs: number): void;
  roundStamps(): string[];
}
export interface SeenStore {
  get(key: string): string | null;
  has(key: string): boolean;
  set(key: string, id: string): void;
  delete(key: string): void;
  prune(): void;
}
export interface NoticeRecord {
  id: string;
  platform: string;
  messageId: string | null;
  sentAt: string;
  botId?: string;
  code?: string;
  text: string;
  prompt: string;
}
export interface NoticeRepositoryPort {
  get(id: string): Notice | null;
  byMessageId(messageId: string): Notice | null;
  all(): Record<string, Notice>;
  match(replyIds: unknown): Notice | null;
  insert(notice: Notice, sentAtMs: number): void;
  nextSeq(): number;
}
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
  messageId: string | null;
  channel: string | null;
}
import type { TimerHandle } from "./clock.ts";

export type { TimerHandle };
export type IdleTimerMap = Map<unknown, TimerHandle>;
export type StallTimerMap = Map<unknown, TimerHandle>;
export type StringMap = Map<unknown, string>;
export type SyntheticBuffer = {
  text?: string;
  timer?: TimerHandle | null;
  openTool?: boolean;
  jobId?: string | null;
  deadline?: number;
  run?: TurnRunRecord;
};
export type SyntheticBufferMap = Map<unknown, SyntheticBuffer>;
export type SessionDelivery = { worker: WorkerHandle; off: () => void };
export type SessionDeliveryMap = Map<unknown, SessionDelivery>;
export type SessionJobHandlers = Map<unknown, (record: InteractionRecord) => void>;
export type ProgressPromises = Map<unknown, Promise<unknown>>;
export type RuntimeInboundMap = Map<unknown, JobInboundRecord>;
export type NoticeMap = Map<unknown, string>;
export type WorkerRegistry = Map<unknown, WorkerHandle>;
export type RunningSet = Set<unknown>;

export interface RuntimeWorkers {
  slotFor(key: string, job?: object | null): string;
  workerFor(key: string, job?: object | null): WorkerHandle | undefined;
  storeWorker(key: string, worker: WorkerHandle, job?: object | null): void;
  dropWorker(key: string, job?: object | null): void;
  childFor(key: string, job?: object | null): WorkerHandle | undefined;
  hasChild(key: string, job?: object | null): boolean;
  storeChild(key: string, worker: WorkerHandle, job?: object | null): void;
  dropChild(key: string, job?: object | null): void;
  loopFor(jobId: unknown): RoundLoop | undefined;
  setLoop(jobId: unknown, loop: RoundLoop): void;
  clearLoop(jobId: unknown): void;
}

export interface RuntimeIdleTimers {
  idleTimerFor(key: string, job?: object | null): TimerHandle | undefined;
  setIdleTimer(key: string, timer: TimerHandle, job?: object | null): void;
  dropIdleTimer(key: string, job?: object | null): void;
}

export interface RuntimeBuffers {
  deliveryFor(key: unknown): SessionDelivery | undefined;
  setDelivery(key: unknown, delivery: SessionDelivery): void;
  dropDelivery(key: unknown): void;
  syntheticFor(key: unknown): SyntheticBuffer | undefined;
  setSynthetic(key: unknown, buffer: SyntheticBuffer): void;
  dropSynthetic(key: unknown): void;
  lastTextFor(key: unknown): string | undefined;
  rememberText(key: unknown, text: string): void;
}

export interface RuntimeRecords {
  setNote(jobId: unknown, code: string): void;
  takeNote(jobId: unknown): string | undefined;
  clearNote(jobId: unknown): void;
  handlerFor(key: string): ((record: InteractionRecord) => void) | undefined;
  setHandler(key: string, handler: (record: InteractionRecord) => void): void;
  clearHandler(key: string): void;
  inboundFor(jobId: unknown): JobInboundRecord | undefined;
  setInbound(jobId: unknown, inbound: JobInboundRecord): void;
  clearInbound(jobId: unknown): void;
}

export interface RunningSetView {
  markRunning(jobId: unknown): void;
  unmarkRunning(jobId: unknown): void;
  runningCount(): number;
}

export interface RuntimeState
  extends RuntimeWorkers, RuntimeIdleTimers, RuntimeBuffers, RuntimeRecords, RunningSetView {}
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
  interrupt(job: JobRecord, opts?: unknown): Promise<unknown> | unknown;
  reapWorker(pid: unknown): Promise<unknown>;
  spawnSuccessor(job: JobRecord, key: string, raw: string): JobRecord;
}
export interface TurnOps {
  dropReceipts(job: JobRecord): Promise<unknown>;
  drainInbox(): void;
}
export interface RestartRecord {
  seq: number;
  status: string;
  requestedAt: string;
  reason: string;
  waitMs: number;
  deadlineAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  waitedMs?: number;
  finishedJobs?: number;
  error: string | null;
  by?: string;
  cancelledAt?: string | null;
  cancelledBy?: string;
}
export interface RestartRepoOps {
  get(): RestartRecord | null;
  save(value: RestartRecord): void;
  set(value: unknown): RestartRecord | null;
}
