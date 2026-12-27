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
  RuntimeState,
} from "./runtime.ts";
import type { NoticePort } from "./notice.ts";

export interface DeliveryDeps {
  adapter: PlatformAdapter;
  timers: Timers;
  route: (job: JobRecord, event: TurnEvent) => Promise<void>;
  appendLog: (record: Record<string, unknown>) => void;
  botIdOfJob: JobCallback;
  clearProgress: JobVoidCallback;
  convs: ConversationStore;
  deliveryBackoff: number[];
  isoNow: () => string;
  jobs: JobStore;
  keyIsBusy: KeyBusy;
  runtime: RuntimeState;
  latestJobFor: LatestJobLookup;
  log: Log;
  noticeRepo: NoticeRepositoryPort;
  notices: NoticePort;
  now: () => number;
  loops: LoopRepositoryPort;
  mediaPort: MediaPort;
}
