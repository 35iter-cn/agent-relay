import type {
  ConversationStore,
  JobStore,
  KeyBusy,
  JobCallback,
  JobRecord,
  RuntimeState,
  DeliverySegment,
  TurnRunRecord,
  ProbeResult,
  RuntimeDeps,
  SpawnFn,
} from "./runtime.ts";
import type { PlatformAdapter } from "./messaging.ts";
import type { Log, RelayConfig } from "./config.ts";
import type { WorkerRuntimePort } from "./worker-runtime.ts";

import type { Timers } from "./clock.ts";

export interface WorkersDeps {
  timers: Timers;
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  botIdOfJob: JobCallback;
  config: RelayConfig;
  convs: ConversationStore;
  db: unknown;
  deps: RuntimeDeps;
  drainInbox: () => void;
  instanceId: string;
  isAnswerSegment: (reason: string | null | undefined, text: string) => boolean;
  isoNow: () => string;
  jobs: JobStore;
  keyIsBusy: KeyBusy;
  log: Log;
  now: () => number;
  probe: (key: string, job?: JobRecord) => Promise<ProbeResult>;
  releaseWaiter: (key: string) => boolean;
  runtime: RuntimeState;
  sendAnswerSegment: (
    job: JobRecord,
    segment: DeliverySegment,
    run: TurnRunRecord,
  ) => Promise<void>;
  workerRuntime: WorkerRuntimePort;
  spawn: SpawnFn;
  syntheticSettleMs: number;
  timings: Record<string, number>;
  workerIdleMs: number;
}
