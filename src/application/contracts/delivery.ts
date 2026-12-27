import type { PlatformAdapter } from "./messaging.ts";
import type { Timers } from "./clock.ts";
import type { TurnEvent } from "../../domain/jobs/turn-machine.ts";
import type { Log } from "./config.ts";
import type { LoopRepositoryPort, MediaPort } from "./persistence.ts";
import type {
  ConversationStore,
  JobCallback,
  JobRecord,
  JobStore,
  JobVoidCallback,
  KeyBusy,
  LatestJobLookup,
  NoticeRepositoryPort,
} from "./runtime.ts";
import type { NoticePort } from "./notice.ts";
import type { RoundLoop } from "../../domain/loops/types.ts";

export interface DeliveryRuntimePort {
  rememberText(key: string, text: string): void;
  lastTextFor(key: string): string | undefined;
  loopFor(job: JobRecord): RoundLoop | null;
}

export interface DeliveryDepsClock {
  now: () => number;
  isoNow: () => string;
  timers: Timers;
}

export interface DeliveryDepsStores {
  jobs: JobStore;
  convs: ConversationStore;
  runtime: DeliveryRuntimePort;
  loops: LoopRepositoryPort;
  noticeRepo: NoticeRepositoryPort;
}

export interface DeliveryDepsOps {
  route: (job: JobRecord, event: TurnEvent) => Promise<void>;
  clearProgress: JobVoidCallback;
  keyIsBusy: KeyBusy;
  latestJobFor: LatestJobLookup;
  deliveryBackoff: number[];
}

export interface DeliveryDepsPlatform {
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  botIdOfJob: JobCallback;
  log: Log;
  notices: NoticePort;
  mediaPort: MediaPort;
}

export interface DeliveryDeps {
  clock: DeliveryDepsClock;
  stores: DeliveryDepsStores;
  ops: DeliveryDepsOps;
  platform: DeliveryDepsPlatform;
}
