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

export interface TurnWorkerDeps {
  timers: Timers;
  emitResult: (key: string, jobId: unknown, event: TurnEvent) => Promise<void>;
  acquireWorker: (
    key: string,
    session: string,
    chain: number,
    inbound: JobInboundRecord,
    job?: JobRecord,
  ) => Promise<WorkerHandle>;
  adapter: PlatformAdapter;
  attachments: AttachmentPort;
  appendLog: (record: Record<string, unknown>) => void;
  armStallTimer: (job: JobRecord, key: string) => void;
  backlogLimit: number;
  botIdOfJob: JobCallback;
  clearProgress: JobVoidCallback;
  clearSyntheticBuffer: (key: string) => void;
  clearTurnWaiting: (job: JobRecord) => void;
  config: RelayConfig;
  conversations: ConversationRepositoryPort;
  convs: ConversationStore;
  deliver: (job: JobRecord) => Promise<{ failed: boolean; retryable: boolean }>;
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
  instanceId: string;
  isAnswerSegment: (reason: string | null | undefined, text: string) => boolean;
  isScheduledLike: (job: JobRecord) => boolean;
  isoNow: () => string;
  jobs: JobStore;
  log: Log;
  loopOfRound: (job: JobRecord) => RoundLoop | null;
  markTurnStarted: (job: JobRecord) => Promise<void>;
  markTurnWaiting: (job: JobRecord) => void | Promise<void>;
  notices: NoticePort;
  souls: SoulRepositoryPort;
  steers: SteerRepositoryPort;
  now: () => number;
  probe: (key: string, job?: JobRecord) => Promise<ProbeResult>;
  hasProgress: (jobId: unknown) => boolean;
  prompts: PromptLibrary;
  pruneSeen: () => void;
  readStartTicks: (pid: unknown) => string | null;
  reloadIdleMs: number;
  rememberDeliveryCtx: (key: string, inbound: JobInboundRecord) => void;
  roundTargetOf: (job: JobRecord) => RoundLoop | null;
  runtime: RuntimeState;
  scheduleIdleClose: (key: string) => void;
  scheduledBrief: (job: JobRecord) => string;
  scheduledFields: (job: JobRecord) => Record<string, string>;
  seen: SeenStore;
  sendAnswerSegment: (
    job: JobRecord,
    segment: DeliverySegment,
    run: TurnRunRecord,
  ) => Promise<void>;
  sessionBound: BoolCallback;
  settleRoundDelivery: (job: JobRecord, delivered: unknown) => Promise<unknown>;
  startProgress: JobVoidCallback;
  syntheticSettleMs: number;
  timings: Record<string, number>;
  workerIdleMs: number;
}
