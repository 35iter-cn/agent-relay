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

export interface RunHandles {
  running: RunningSet;
  notes: NoticeMap;
  runtimeInbounds: RuntimeInboundMap;
  children: WorkerRegistry;
  stallTimers: StallTimerMap;
  sessionJobHandlers: SessionJobHandlers;
  progressPromises: ProgressPromises;
  lastDeliveredText: StringMap;
}

export function createRunHandles(): RunHandles {
  const running: RunningSet = new Set();
  const notes: NoticeMap = new Map();
  const runtimeInbounds: RuntimeInboundMap = new Map<string, JobInboundRecord>();
  const children: WorkerRegistry = new Map();
  const stallTimers: StallTimerMap = new Map();
  const sessionJobHandlers: SessionJobHandlers = new Map();
  const progressPromises: ProgressPromises = new Map();
  const lastDeliveredText: StringMap = new Map();
  return {
    running,
    notes,
    runtimeInbounds,
    children,
    stallTimers,
    sessionJobHandlers,
    progressPromises,
    lastDeliveredText,
  };
}
