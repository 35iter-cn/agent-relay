import type {
  ConversationStore,
  JobStore,
  KeyBusy,
  JobCallback,
  JobRecord,
  DeliverySegment,
  TurnRunRecord,
  ProbeResult,
  RuntimeDeps,
  SpawnFn,
} from "../contracts/runtime.ts";
import type { ActorState } from "./actor-state.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log, RelayConfig } from "../contracts/config.ts";
import type { WorkerRuntimePort } from "../contracts/worker-runtime.ts";

import type { Timers } from "../contracts/clock.ts";

export interface WorkersDepsClock {
  timers: Timers;
  timings: Record<string, number>;
  now: () => number;
  isoNow: () => string;
  instanceId: string;
  syntheticSettleMs: number;
  workerIdleMs: number;
}

export interface WorkersDepsStores {
  jobs: JobStore;
  convs: ConversationStore;
  runtime: ActorState;
  deps: RuntimeDeps;
}

export interface WorkersDepsOps {
  drainInbox: () => void;
  probe: (key: string, job?: JobRecord) => Promise<ProbeResult>;
  releaseWaiter: (key: string) => boolean;
  sendAnswerSegment: (
    job: JobRecord,
    segment: DeliverySegment,
    run: TurnRunRecord,
  ) => Promise<void>;
  spawn: SpawnFn;
  workerRuntime: WorkerRuntimePort;
  keyIsBusy: KeyBusy;
}

export interface WorkersDepsPlatform {
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  botIdOfJob: JobCallback;
  config: RelayConfig;
  log: Log;
  isAnswerSegment: (reason: string | null | undefined, text: string) => boolean;
}

export interface WorkersDeps {
  clock: WorkersDepsClock;
  stores: WorkersDepsStores;
  ops: WorkersDepsOps;
  platform: WorkersDepsPlatform;
}
