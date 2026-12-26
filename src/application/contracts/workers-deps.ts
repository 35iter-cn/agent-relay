import type { ApplicationServices } from "../contracts/services.ts";
import type {
  ConversationStore,
  JobStore,
  KeyBusy,
  JobCallback,
  MapOps,
  PoolRegistry,
  IdleTimerMap,
  StringMap,
  SyntheticBufferMap,
  SessionDeliveryMap,
  SessionJobHandlers,
  PoolByKey,
  JobRecord,
  RunningSet,
  WorkerRegistry,
  DeliverySegment,
  TurnRunRecord,
  ProbeResult,
  RuntimeDeps,
  SpawnFn,
} from "../contracts/runtime.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log, RelayConfig } from "../contracts/config.ts";

export interface WorkersDeps {
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  botIdOfJob: JobCallback;
  children: WorkerRegistry;
  config: RelayConfig;
  convs: ConversationStore;
  db: unknown;
  deps: RuntimeDeps;
  drainInbox: () => void;
  idleTimers: IdleTimerMap;
  instanceId: string;
  isAnswerSegment: (reason: string | null | undefined, text: string) => boolean;
  isoNow: () => string;
  jobs: JobStore;
  keyIsBusy: KeyBusy;
  lastDeliveredText: StringMap;
  log: Log;
  mapDelete: MapOps["mapDelete"];
  mapGet: MapOps["mapGet"];
  mapSet: MapOps["mapSet"];
  now: () => number;
  poolByKey: PoolByKey;
  poolOpts: Record<string, unknown>;
  pools: PoolRegistry;
  probe: (key: string, job?: JobRecord) => Promise<ProbeResult>;
  releaseWaiter: (key: string) => boolean;
  running: RunningSet;
  sendAnswerSegment: (
    job: JobRecord,
    segment: DeliverySegment,
    run: TurnRunRecord,
  ) => Promise<void>;
  services: ApplicationServices;
  sessionDelivery: SessionDeliveryMap;
  sessionJobHandlers: SessionJobHandlers;
  spawn: SpawnFn;
  syntheticBuffers: SyntheticBufferMap;
  syntheticSettleMs: number;
  timings: Record<string, number>;
  workerIdleMs: number;
  workers: WorkerRegistry;
}
