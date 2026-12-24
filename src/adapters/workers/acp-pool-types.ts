
/**
 * One ACP process, N session slots. Frames route by params.sessionId (via childToParent).
 * No queue inside the pool — agent prompt is fire-and-forget at the harness; relay
 * concurrency stays on queue.maxWorkers.
 */
export type PoolSlot = {
  key: any;
  idleSince: number | null;
  promptBusy: boolean;
  turnOpen: boolean;
  firstContentAt: number | null;
  lastActivityAt: number | null;
  running: boolean;
  wake: boolean;
  assistantText: string;
  turnHadText: boolean;
  claimedAt?: number | null;
  listeners: Set<(record: any) => void>;
  settleWaiters: Set<() => void>;
};

export type PoolHandshakeApi = {
  request: (method: string, params?: Record<string, any>, timeoutMs?: number) => Promise<any>;
  notify: (method: string, params?: Record<string, any>) => boolean;
  log: (...args: any[]) => void;
  cwd: string;
  resumeSessionId: any;
  setSessionId: (id: any) => void;
  pool?: boolean;
};


