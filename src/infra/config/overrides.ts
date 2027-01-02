export interface CoreTimings {
  stallMs?: number;
  toolStallMs?: number;
  firstFrameMs?: number;
  syntheticToolMaxMs?: number;
  loopNoticeMs?: number;
  loopRenoticeMs?: number;
  loopParkMs?: number;
  loopNoticeMax?: number;
}

export interface CoreOverrides {
  workerIdleMs?: number;
  reloadIdleMs?: number;
  syntheticSettleMs?: number;
  loopThrottleMs?: number;
  deliveryRetryMs?: number;
  timings?: CoreTimings;
  restart?: { waitMs?: number; settleMs?: number };
}
