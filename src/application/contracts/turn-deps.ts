import type { PromptLibrary } from "../prompts/assemble.ts";
import type { NoticeService } from "../use-cases/notice-emit.ts";
import type { ApplicationServices } from "../contracts/services.ts";
import type {
  BoolCallback,
  ConversationStore,
  JobStore,
  JobCallback,
  JobVoidCallback,
  MapOps,
  PoolRegistry,
  IdleTimerMap,
  StringMap,
  NoticeMap,
  SyntheticBufferMap,
  SessionDeliveryMap,
  SessionJobHandlers,
  ProgressPromises,
  PoolByKey,
  RuntimeInboundMap,
  WorkerHandle,
  RunningSet,
  SeenStore,
  WorkerRegistry,
  JobRecord,
  JobInboundRecord,
  DeliverySegment,
  TurnRunRecord,
  RoundState,
  RoundLoop,
  ProbeResult,
  RuntimeDeps,
} from "../contracts/runtime.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log, RelayConfig } from "../contracts/config.ts";

export interface TurnWorkerDeps {
  acquireWorker: (
    key: string,
    session: string,
    chain: number,
    inbound: JobInboundRecord,
    job?: JobRecord,
  ) => Promise<WorkerHandle>;
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  armStallTimer: (job: JobRecord, key: string) => void;
  backlogLimit: number;
  botIdOfJob: JobCallback;
  children: WorkerRegistry;
  clearProgress: JobVoidCallback;
  clearSyntheticBuffer: (key: string) => void;
  clearTurnWaiting: (job: JobRecord) => void;
  config: RelayConfig;
  convs: ConversationStore;
  db: unknown;
  deliver: (job: JobRecord) => Promise<string | undefined>;
  deliverRound: (job: JobRecord) => Promise<unknown>;
  deliverRoundMessage: (
    job: JobRecord,
    segment: DeliverySegment,
    run: TurnRunRecord,
    state: RoundState,
  ) => Promise<void>;
  deps: RuntimeDeps;
  disarmStallTimer: (key: string) => void;
  drainInbox: () => void;
  dropReceipts: (job: JobRecord) => Promise<unknown>;
  finishRound: (job: JobRecord) => Promise<void>;
  identifierLine: JobCallback;
  idleTimers: IdleTimerMap;
  instanceId: string;
  isAnswerSegment: (reason: string | null | undefined, text: string) => boolean;
  isScheduledLike: (job: JobRecord) => boolean;
  isoNow: () => string;
  jobs: JobStore;
  lastDeliveredText: StringMap;
  log: Log;
  loopOfRound: (job: JobRecord) => RoundLoop | null;
  mapDelete: MapOps["mapDelete"];
  mapGet: MapOps["mapGet"];
  mapHas: MapOps["mapHas"];
  mapSet: MapOps["mapSet"];
  markTurnStarted: (job: JobRecord) => Promise<void>;
  markTurnWaiting: (job: JobRecord) => void | Promise<void>;
  notes: NoticeMap;
  notices: NoticeService;
  now: () => number;
  poolByKey: PoolByKey;
  poolOpts: Record<string, unknown>;
  pools: PoolRegistry;
  probe: (key: string, job?: JobRecord) => Promise<ProbeResult>;
  progressPromises: ProgressPromises;
  prompts: PromptLibrary;
  pruneSeen: () => void;
  readStartTicks: (pid: unknown) => string | null;
  rememberDeliveryCtx: (key: string, inbound: JobInboundRecord) => void;
  roundStartedAt: (job: JobRecord) => number;
  roundTargetOf: (job: JobRecord) => RoundLoop | null;
  running: RunningSet;
  runtimeInbounds: RuntimeInboundMap;
  scheduleIdleClose: (key: string) => void;
  scheduledBrief: (job: JobRecord) => string;
  scheduledFields: (job: JobRecord) => Record<string, string>;
  seen: SeenStore;
  sendAnswerSegment: (
    job: JobRecord,
    segment: DeliverySegment,
    run: TurnRunRecord,
  ) => Promise<void>;
  services: ApplicationServices;
  sessionBound: BoolCallback;
  sessionDelivery: SessionDeliveryMap;
  sessionJobHandlers: SessionJobHandlers;
  settleRoundDelivery: (job: JobRecord, delivered: unknown) => Promise<unknown>;
  slotFor: MapOps["slotFor"];
  startProgress: JobVoidCallback;
  syntheticBuffers: SyntheticBufferMap;
  syntheticSettleMs: number;
  timings: Record<string, number>;
  workerIdleMs: number;
  workers: WorkerRegistry;
}
