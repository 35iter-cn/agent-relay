import type { MediaPayload } from "../../domain/jobs/types.ts";
export type Now = () => number;
export type IsoNow = () => string;
export type AppendLog = (record: Record<string, unknown>) => void;
export type JobCallback = (job: unknown) => string;
export type JobVoidCallback = (job: unknown) => void | Promise<void>;
export type KeyCallback = (key: string) => unknown;
export type BoolCallback = (entry: unknown) => boolean;
export interface MapOps {
  mapGet(map: Map<unknown, any>, key: unknown, job?: unknown): any;
  mapHas(map: Map<unknown, any>, key: unknown, job?: unknown): boolean;
  mapSet(map: Map<unknown, any>, key: unknown, value: any, job?: unknown): any;
  mapDelete(map: Map<unknown, any>, key: unknown, job?: unknown): void;
  slotFor(key: unknown, job?: unknown): any;
}

import type { Job, JobInboundInput } from "../../domain/jobs/types.ts";
import type { Loop } from "../../domain/loops/types.ts";

export type LooseRecord = Record<string, any>;
export type JobRecord = Job & LooseRecord;
export type LoopRecord = LooseRecord;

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
  get(key: string): LooseRecord;
  ensure(key: string, opts?: Record<string, unknown>): LooseRecord;
  channelMap(): Record<string, string>;
  prune(nowMs: number, retentionMs: number): { dropped: number; threads: number };
}

export interface LoopStore {
  get(id: string): LoopRecord | null;
  list(): LoopRecord[];
  add(loop: LoopRecord): LoopRecord | null;
  purge(loopId: string, jobIds?: string[]): void;
}

export interface MetaStore {
  get(key: string): string | null;
  set(key: string, value: unknown): void;
  bootNotice(): LooseRecord | null;
  setBootNotice(boot: unknown): void;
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

export interface NoticeRepositoryPort {
  get(id: string): LooseRecord | null;
  byMessageId(messageId: string): LooseRecord | null;
  all(): Record<string, LooseRecord>;
}

export type RuntimeMap = Map<unknown, any>;
export type WorkerRegistry = Map<unknown, any>;
export type PoolRegistry = Map<unknown, any>;
export type RunningSet = Set<unknown>;
export type LatestJobLookup = (key: string) => JobRecord | null;
export interface KeyBusy {
  (key: string, job?: JobRecord | null): boolean;
}
export interface JobDelivery {
  (job: JobRecord): Promise<unknown>;
}

export type RuntimeCallback = (...args: any[]) => any;

export type CommandAction = RuntimeCallback;
export type AcceptJobFn = (...args: any[]) => JobRecord;
export type InterruptFn = (job: JobRecord, opts?: unknown) => Promise<unknown> | unknown;
export type PruneSeenFn = () => void;
export type RoundStartedAtFn = (job: JobRecord) => number;
export type GuardBacklogFn = (job: JobRecord) => boolean;
export type ProbeFn = (key: string, job?: JobRecord) => Promise<unknown>;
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
export interface RestartRepoOps {
  get(): LooseRecord | null;
  save(value: unknown): void;
  set(value: unknown): LooseRecord | null;
}
