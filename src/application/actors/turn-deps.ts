import type { PromptLibrary } from "../contracts/prompts.ts";
import type { Timers } from "../contracts/clock.ts";
import type { TurnEvent } from "../../domain/jobs/turn-machine.ts";
import type { NoticePort } from "../contracts/notice.ts";
import type {
  AttachmentPort,
  ConversationRepositoryPort,
  SoulRepositoryPort,
  SteerRepositoryPort,
} from "../contracts/persistence.ts";
import type {
  BoolCallback,
  ConversationStore,
  JobStore,
  JobCallback,
  JobVoidCallback,
  WorkerHandle,
  SeenStore,
  JobRecord,
  JobInboundRecord,
  DeliverySegment,
  TurnRunRecord,
  RoundState,
  RoundLoop,
  ProbeResult,
  RuntimeDeps,
} from "../contracts/runtime.ts";
import type { ActorState } from "./actor-state.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log, RelayConfig } from "../contracts/config.ts";

export interface TurnClockDeps {
  timers: Timers;
  timings: Record<string, number>;
  now: () => number;
  isoNow: () => string;
  instanceId: string;
  backlogLimit: number;
  reloadIdleMs: number;
  syntheticSettleMs: number;
  workerIdleMs: number;
}

export interface TurnStoreDeps {
  jobs: JobStore;
  convs: ConversationStore;
  seen: SeenStore;
  conversations: ConversationRepositoryPort;
  souls: SoulRepositoryPort;
  steers: SteerRepositoryPort;
}

export interface TurnFlowDeps {
  emitResult: (key: string, jobId: unknown, event: TurnEvent) => Promise<void>;
  drainInbox: () => void;
  probe: (key: string, job?: JobRecord) => Promise<ProbeResult>;
  startProgress: JobVoidCallback;
  hasProgress: (jobId: unknown) => boolean;
  clearProgress: JobVoidCallback;
  dropReceipts: (job: JobRecord) => Promise<unknown>;
  runtime: ActorState;
  markTurnStarted: (job: JobRecord) => Promise<void>;
  markTurnWaiting: (job: JobRecord) => void | Promise<void>;
}

export interface TurnLifecycleDeps {
  acquireWorker: (
    key: string,
    session: string,
    chain: number,
    inbound: JobInboundRecord,
    job?: JobRecord,
  ) => Promise<WorkerHandle>;
  armStallTimer: (job: JobRecord, key: string) => void;
  disarmStallTimer: (key: string) => void;
  scheduleIdleClose: (key: string) => void;
  clearSyntheticBuffer: (key: string) => void;
  clearTurnWaiting: (job: JobRecord) => void;
}

export interface TurnDeliveryDeps {
  deliver: (job: JobRecord) => Promise<{ failed: boolean; retryable: boolean }>;
  deliverRound: (job: JobRecord) => Promise<unknown>;
  deliverRoundMessage: (
    job: JobRecord,
    segment: DeliverySegment,
    run: TurnRunRecord,
    state: RoundState,
  ) => Promise<void>;
  settleRoundDelivery: (job: JobRecord, delivered: unknown) => Promise<unknown>;
  sendAnswerSegment: (
    job: JobRecord,
    segment: DeliverySegment,
    run: TurnRunRecord,
  ) => Promise<void>;
  rememberDeliveryCtx: (key: string, inbound: JobInboundRecord) => void;
  finishRound: (job: JobRecord) => Promise<void>;
  loopOfRound: (job: JobRecord) => RoundLoop | null;
  roundTargetOf: (job: JobRecord) => RoundLoop | null;
}

export interface TurnPlatformDeps {
  adapter: PlatformAdapter;
  attachments: AttachmentPort;
  prompts: PromptLibrary;
  config: RelayConfig;
  log: Log;
  appendLog: (record: Record<string, unknown>) => void;
  botIdOfJob: JobCallback;
  notices: NoticePort;
}

export interface TurnRulesDeps {
  isAnswerSegment: (reason: string | null | undefined, text: string) => boolean;
  isScheduledLike: (job: JobRecord) => boolean;
  scheduledBrief: (job: JobRecord) => string;
  scheduledFields: (job: JobRecord) => Record<string, string>;
  sessionBound: BoolCallback;
  readStartTicks: (pid: unknown) => string | null;
  pruneSeen: () => void;
  deps: RuntimeDeps;
}

export interface TurnWorkerDeps {
  clock: TurnClockDeps;
  stores: TurnStoreDeps;
  flow: TurnFlowDeps;
  lifecycle: TurnLifecycleDeps;
  delivery: TurnDeliveryDeps;
  platform: TurnPlatformDeps;
  rules: TurnRulesDeps;
}
