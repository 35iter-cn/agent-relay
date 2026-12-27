import type {
  ConversationStore,
  JobStore,
  KeyBusy,
  JobCallback,
  IdleTimerMap,
  StringMap,
  SyntheticBufferMap,
  SessionDeliveryMap,
  SessionJobHandlers,
  JobRecord,
  RunningSet,
  WorkerRegistry,
  DeliverySegment,
  TurnRunRecord,
  ProbeResult,
  RuntimeDeps,
  SpawnFn,
} from "./runtime.ts";
import type { PlatformAdapter } from "./messaging.ts";
import type { Log, RelayConfig } from "./config.ts";
import type { WorkerRuntimePort } from "./worker-runtime.ts";
import type { MapOps } from "../../domain/shared/maps.ts";

import type { Timers } from "./clock.ts";

export interface WorkersDeps {
  timers: Timers;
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
  probe: (key: string, job?: JobRecord) => Promise<ProbeResult>;
  releaseWaiter: (key: string) => boolean;
  running: RunningSet;
  sendAnswerSegment: (
    job: JobRecord,
    segment: DeliverySegment,
    run: TurnRunRecord,
  ) => Promise<void>;
  workerRuntime: WorkerRuntimePort;
  sessionDelivery: SessionDeliveryMap;
  sessionJobHandlers: SessionJobHandlers;
  spawn: SpawnFn;
  syntheticBuffers: SyntheticBufferMap;
  syntheticSettleMs: number;
  timings: Record<string, number>;
  workerIdleMs: number;
  workers: WorkerRegistry;
}
