import type { MediaPayload, Job, JobInboundInput } from "../../domain/jobs/types.ts";
import type { Loop } from "../../domain/loops/types.ts";

export type Now = () => number;
export type IsoNow = () => string;
export type AppendLog = (record: Record<string, unknown>) => void;
export type JobCallback = (job: unknown) => string;
export type JobVoidCallback = (job: unknown) => void | Promise<void>;
export type KeyCallback = (key: string) => unknown;
export type BoolCallback = (entry: unknown) => boolean;

export interface MapOps {
  mapGet<T>(map: Map<unknown, T>, key: unknown, job?: unknown): T | undefined;
  mapHas<T>(map: Map<unknown, T>, key: unknown, job?: unknown): boolean;
  mapSet<T>(map: Map<unknown, T>, key: unknown, value: T, job?: unknown): unknown;
  mapDelete<T>(map: Map<unknown, T>, key: unknown, job?: unknown): void;
  slotFor(key: unknown, job?: unknown): unknown;
}

export type InboundRecord = Job["inbound"];
export type JobInboundRecord = JobInboundInput & Partial<InboundRecord>;
export type JobInbound = InboundRecord & { key?: string | null; session?: string | null; noticeId?: number | null };

export interface JobReceipt {
  channel: string | null;
  messageId: string | null;
  at?: string | null;
  name?: string | null;
  botId?: string | null;
}

export interface JobSteer {
  ts: number;
  messageId: string | null;
  at: string | null;
  text: string;
  chars: number;
  disposition: string;
  consumed: boolean;
  kind?: string;
}

export interface JobActivity {
  at: number;
  open: unknown;
}

export interface JobRecord extends Job {
  inbound: JobInbound;
  conversationId?: number | null;
  targetRoundId?: number | null;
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
  raw?: string;
  cutoffAt?: string | null;
  cutoffBasis?: string | null;
  autoTerminated?: string | null;
  stallCancelled?: boolean;
  mergedInto?: string | null;
  turnStartedAt?: number | null;
  lastActivityAt?: string | null;
  budgetMs?: number | null;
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
  budgetNoticedAt?: string | null;
  budgetGracedAt?: string | null;
  budgetEndsAt?: string | null;
  budgetEndedAt?: string | null;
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
}

export interface DeliveryContext {
  channel?: string | null;
  replyTo?: string | null;
  messageId?: string | null;
  thread?: string | null;
  botId?: string | null;
  authorId?: string | null;
  channelPost?: string | null;
}

export interface ConversationRecord {
  key: string;
  conversationId?: number | null;
  threadId?: number | null;
  loopRoundId?: number | null;
  loopId?: string;
  round?: number;
  botId?: string | null;
  session: string;
  rootText?: string | null;
  lastMsgTs?: string | null;
  messageId?: string | null;
  activeJob?: string | null;
  channel?: string | null;
  harnessSessionId?: string | null;
  harnessSessionFile?: string | null;
  deliveryCtx?: DeliveryContext | null;
  noticeId?: number | null;
  resetReason?: string | null;
  resetSession?: unknown;
}

export interface RoundLoop {
  id: string;
  title?: string | null;
  round?: number;
  prompt?: string;
  promptFile?: string;
  dir?: string;
  last?: string;
  trigger?: string;
  lateMs?: number;
  botId?: string;
  resume?: boolean;
  lastRunAt?: string | null;
  lastRunId?: string | null;
  lastOutcome?: string | null;
  failStreak?: number;
}

export type LoopRecord = Loop & {
  lastMessageId?: string | null;
  createdBy?: unknown;
};

export interface JobStore {
  get(id: string): JobRecord | null;
  list(): JobRecord[];
  add(job: JobRecord): JobRecord;
  save(job: JobRecord): JobRecord | null;
  build(inbound: JobInboundInput, nowIso: () => string, overrides?: Record<string, unknown>): JobRecord;
  queued(nowMs?: number): JobRecord[];
  queuedCount(): number;
  latestForKey(key: string): JobRecord | null;
  findByDedupe(key: string): JobRecord | null;
  findByName(name: string): JobRecord | null;
  delete(id: string): void;
}

export interface ConversationStore {
  get(key: string): ConversationRecord;
  ensure(key: string, opts?: Record<string, unknown>): ConversationRecord;
  channelMap(): Record<string, string>;
  prune(nowMs: number, retentionMs: number): { dropped: number; threads: number };
}

export interface LoopStore {
  get(id: string): LoopRecord | null;
  list(): LoopRecord[];
  add(loop: LoopRecord): LoopRecord | null;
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
  get(id: string): NoticeRecord | null;
  byMessageId(messageId: string): NoticeRecord | null;
  all(): Record<string, NoticeRecord>;
}

export type SpawnFn = (...args: never[]) => unknown;
export type WorkerFactory = (options: Record<string, unknown>) => WorkerHandle;
export type PoolFactory = (options: Record<string, unknown>) => PoolHandle;
export interface RuntimeDeps {
  workerFactory?: WorkerFactory;
  workerFactoryForKind?: (options: { kind: string }) => WorkerFactory;
  poolFactoryForKind?: (options: { kind: string }) => PoolFactory;
  fetch?: (...args: unknown[]) => Promise<unknown>;
  [key: string]: unknown;
}

export interface WorkerStateSnapshot {
  isStreaming?: boolean;
  pendingMessageCount?: number;
  sessionId?: string | null;
  sessionFile?: string | null;
  [key: string]: unknown;
}

export interface WorkerExit {
  code: number | null;
  signal: string | null;
}

export interface WorkerHandle {
  mode?: string;
  kind?: string;
  pid?: number | null;
  poolId?: string | null;
  acpSessionId?: string | null;
  steerMode?: string;
  exited: () => unknown;
  state: (opts?: unknown) => Promise<WorkerStateSnapshot | null>;
  prompt: (input: unknown) => Promise<string>;
  steer: (input: unknown) => Promise<string | null>;
  abort: (opts?: unknown) => Promise<unknown>;
  kill: (signal: string) => unknown;
  stderrTail: (limit?: number) => string;
  onEvent: (listener: (record: Record<string, unknown>) => void) => () => void;
  onExit: (listener: (exited: WorkerExit) => void) => () => void;
  waitSettled?: (timeoutMs?: number) => Promise<boolean>;
  hasOtherRunning?: () => boolean;
  on?: (event: string, fn: (...args: unknown[]) => void) => void;
  off?: () => void;
  close: () => Promise<unknown>;
  setWakeBusy?: (busy: unknown) => void;
  command?: (type: string) => Promise<unknown>;
  [key: string]: unknown;
}

export interface PoolHandle {
  exited(): boolean;
  slots: Map<string, unknown>;
  sessionWorker(sessionId: string, key?: unknown): WorkerHandle;
  closeSession(sessionId: string): Promise<{ sessionId: string; closed: boolean; supported: boolean }>;
  close(): Promise<void>;
  busy(): boolean;
  recycle(): Promise<unknown>;
  open(opts?: unknown): Promise<{ sessionId: string; poolId: string }>;
  openedAt: number;
  maxAgeMs: number;
  maxSessions: number;
  [key: string]: unknown;
}

export interface ProbeResult {
  kind: string;
  pending: number;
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

export type TimerHandle = ReturnType<typeof setTimeout>;
export type IdleTimerMap = Map<unknown, TimerHandle>;
export type StallTimerMap = Map<unknown, ReturnType<typeof setInterval>>;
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
export type SessionDelivery = { worker: WorkerHandle; off?: () => void };
export type SessionDeliveryMap = Map<unknown, SessionDelivery>;
export type SessionJobHandlers = Map<unknown, (record: Record<string, unknown>) => void>;
export type ProgressPromises = Map<unknown, Promise<unknown>>;
export type PoolByKey = Map<unknown, { poolId: string; sessionId: string }>;
export type RuntimeInboundMap = Map<unknown, JobInboundRecord>;
export type NoticeMap = Map<unknown, string>;
export type RuntimeMap = Map<unknown, unknown>;
export type WorkerRegistry = Map<unknown, WorkerHandle>;
export type PoolRegistry = Map<unknown, PoolHandle>;
export type RunningSet = Set<unknown>;
export type LatestJobLookup = (key: string) => JobRecord | null;
export interface KeyBusy {
  (key: string, job?: JobRecord | null): boolean;
}
export interface JobDelivery {
  (job: JobRecord): Promise<unknown>;
}

export type AcceptJobFn = (inbound: JobInboundInput, opts?: { notice?: unknown }, overrides?: Record<string, unknown>) => JobRecord;
export type InterruptFn = (job: JobRecord, opts?: unknown) => Promise<unknown> | unknown;
export type PruneSeenFn = () => void;
export type RoundStartedAtFn = (job: JobRecord) => number;
export type GuardBacklogFn = (job: JobRecord) => boolean;
export type ProbeFn = (key: string, job?: JobRecord) => Promise<ProbeResult>;
export type DropReceiptsFn = (job: JobRecord) => Promise<unknown> | void;

export interface DeliveryOps {
  deliver(job: JobRecord): Promise<unknown>;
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
  save(value: unknown): void;
  set(value: unknown): RestartRecord | null;
}
