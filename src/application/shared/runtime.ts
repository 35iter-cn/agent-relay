import type {
  JobInboundRecord,
  NoticeMap,
  ProgressPromises,
  RunningSet,
  SessionJobHandlers,
  StallTimerMap,
  StringMap,
  RuntimeInboundMap,
  WorkerRegistry,
} from "../contracts/runtime.ts";

export class RunHandles {
  running: RunningSet = new Set();
  notes: NoticeMap = new Map();
  runtimeInbounds: RuntimeInboundMap = new Map<string, JobInboundRecord>();
  children: WorkerRegistry = new Map();
  stallTimers: StallTimerMap = new Map();
  sessionJobHandlers: SessionJobHandlers = new Map();
  progressPromises: ProgressPromises = new Map();
  lastDeliveredText: StringMap = new Map();
}
