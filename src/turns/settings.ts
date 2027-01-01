export interface TurnSettings {
  cwd: string;
  maxWorkers: number;
  backlogLimit: number;
  workerIdleMs: number;
  reloadIdleMs: number;
  syntheticSettleMs: number;
  syntheticToolMaxMs: number;
  stallMs: number;
  toolStallMs: number;
  firstFrameMs: number;
  loopNoticeMs: number;
  loopRenoticeMs: number;
  loopParkMs: number;
  loopNoticeMax: number;
  deliveryRetryMs?: number;
  deliveryBackoffMs: number[];
}
