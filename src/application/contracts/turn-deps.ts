import type { PromptLibrary } from "./prompts.ts";
import type { Timers } from "./clock.ts";
import type { TurnEvent } from "../../domain/jobs/turn-machine.ts";
import type { NoticePort } from "./notice.ts";
import type {
  AttachmentPort,
  ConversationRepositoryPort,
  SoulRepositoryPort,
  SteerRepositoryPort,
} from "./persistence.ts";
import type {
  BoolCallback,
  ConversationStore,
  JobStore,
  JobCallback,
  JobVoidCallback,
  WorkerHandle,
  RuntimeState,
  SeenStore,
  JobRecord,
  JobInboundRecord,
  DeliverySegment,
  TurnRunRecord,
  RoundState,
  RoundLoop,
  ProbeResult,
  RuntimeDeps,
} from "./runtime.ts";
import type { PlatformAdapter } from "./messaging.ts";
import type { Log, RelayConfig } from "./config.ts";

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
  runtime: RuntimeState;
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

export interface TurnWorkerDeps
  extends
    TurnClockDeps,
    TurnStoreDeps,
    TurnFlowDeps,
    TurnLifecycleDeps,
    TurnDeliveryDeps,
    TurnPlatformDeps,
    TurnRulesDeps {}
