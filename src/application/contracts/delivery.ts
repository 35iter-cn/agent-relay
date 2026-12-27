import type { PlatformAdapter } from "./messaging.ts";
import type { Timers } from "./clock.ts";
import type { Log } from "./config.ts";
import type { LoopRepositoryPort, MediaPort } from "./persistence.ts";
import type {
  ConversationStore,
  JobCallback,
  JobStore,
  JobVoidCallback,
  KeyBusy,
  LatestJobLookup,
  NoticeRepositoryPort,
  StringMap,
} from "./runtime.ts";
import type { NoticePort } from "./notice.ts";

export interface DeliveryDeps {
  adapter: PlatformAdapter;
  timers: Timers;
  appendLog: (record: Record<string, unknown>) => void;
  botIdOfJob: JobCallback;
  clearProgress: JobVoidCallback;
  convs: ConversationStore;
  deliveryBackoff: number[];
  isoNow: () => string;
  jobs: JobStore;
  keyIsBusy: KeyBusy;
  lastDeliveredText: StringMap;
  latestJobFor: LatestJobLookup;
  log: Log;
  noticeRepo: NoticeRepositoryPort;
  notices: NoticePort;
  now: () => number;
  loops: LoopRepositoryPort;
  mediaPort: MediaPort;
}
