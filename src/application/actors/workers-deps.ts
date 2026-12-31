import type {
  ConversationStore,
  JobStore,
  KeyBusy,
  JobCallback,
  JobRecord,
  JobVoidCallback,
  ProbeResult,
  RuntimeDeps,
  SpawnFn,
} from "../contracts/runtime.ts";
import type { ActorState } from "./actor-state.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { RelayConfig } from "../contracts/config.ts";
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
  deliver: (job: JobRecord) => Promise<{ failed: boolean; retryable: boolean }>;
  spawn: SpawnFn;
  workerRuntime: WorkerRuntimePort;
  keyIsBusy: KeyBusy;
  startProgress: JobVoidCallback;
  clearProgress: JobVoidCallback;
}

export interface WorkersDepsPlatform {
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  botIdOfJob: JobCallback;
  config: RelayConfig;
}

export interface WorkersDeps {
  clock: WorkersDepsClock;
  stores: WorkersDepsStores;
  ops: WorkersDepsOps;
  platform: WorkersDepsPlatform;
}
