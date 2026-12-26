import type { spawn as spawnProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import type { Log } from "../../application/contracts/config.ts";
import type {
  PoolByKey,
  WorkerExit,
  WorkerFactoryOptions,
  WorkerPromptInput,
} from "../../application/contracts/runtime.ts";
import type { WorkerListener, WorkerRecord } from "./types.ts";
import type { AcpContentBlock, AcpPoolContentFn } from "./acp-pool-content.ts";

export type PoolSlot = {
  key: unknown;
  idleSince: number | null;
  promptBusy: boolean;
  promptGeneration: number;
  turnOpen: boolean;
  firstContentAt: number | null;
  lastActivityAt: number | null;
  running: boolean;
  wake: boolean;
  assistantText: string;
  turnHadText: boolean;
  claimedAt?: number | null;
  listeners: Set<WorkerListener>;
  settleWaiters: Set<() => void>;
};

export interface PendingEntry {
  resolve: (value: Record<string, unknown> | null) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout> | null;
  method: string;
}

export interface PoolHandshakeApi {
  request: (
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown> | null>;
  notify: (method: string, params?: Record<string, unknown>) => boolean;
  log: Log;
  cwd: string;
  resumeSessionId: string | null;
  setSessionId: (id: string | null) => void;
  pool?: boolean;
}

export interface AcpPoolState {
  kind: string;
  bin: string;
  pid: number | null;
  openedAt: number;
  slots: Map<string, PoolSlot>;
  childToParent: Map<string, string>;
  maxSessions: number;
  maxAgeMs: number;
}

export type AcpPoolHandshake = (api: PoolHandshakeApi) => Promise<Record<string, unknown> | null>;

export type AcpPoolOptions = Omit<
  WorkerFactoryOptions,
  "handshake" | "deps" | "log" | "bin" | "kind" | "defaultArgs" | "byKey" | "promptCompleteMethods"
> & {
  kind: string;
  bin: string;
  defaultArgs: string[];
  handshake: AcpPoolHandshake;
  deps?: { spawn?: typeof spawnProcess; maxSessions?: number; maxAgeMs?: number } & Record<
    string,
    unknown
  >;
  log?: Log;
  promptCompleteMethods?: string[];
  byKey?: PoolByKey | null;
  poolId?: string | null;
};

export interface PoolFramesContext {
  pool: AcpPoolState;
  completeMethods: Set<string>;
  pending: Map<number, PendingEntry>;
  write: (record: Record<string, unknown>) => boolean;
  emitFor: (sessionId: string | null | undefined, record: WorkerRecord) => void;
  log: Log;
  droppedOnce: Map<string, Set<string>>;
}

export interface AcpPoolApiContext {
  id: string;
  kind: string;
  pool: AcpPoolState;
  byKey: PoolByKey | null;
  CLAIM_TTL_MS: number;
  open: (opts?: {
    resumeSessionId?: string | null;
    key?: unknown;
  }) => Promise<{ sessionId: string; poolId: string }>;
  ensureProcess: () => Promise<boolean>;
  request: (
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown> | null>;
  notify: (method: string, params?: Record<string, unknown>) => boolean;
  log: Log;
  emitFor: (sessionId: string | null | undefined, record: WorkerRecord) => void;
  settleTurn: (
    sessionId: string | null | undefined,
    stopReason?: string,
    detail?: { via?: unknown; promptId?: unknown },
  ) => void;
  contentOf: AcpPoolContentFn;
  ensureSlot: (sessionId: string, key?: unknown) => PoolSlot;
  exitListeners: Set<(exited: WorkerExit) => void>;
  globalListeners: Set<WorkerListener>;
  getSupportsClose: () => boolean;
  getSteeringSupported: () => boolean;
  getExited: () => { code: number | null; signal: string | null } | null;
  getStderr: () => string;
  getChild: () => ChildProcessWithoutNullStreams | null;
  getPendingOpens: () => number;
  setClosed: (value: boolean) => void;
  setReady: (value: Promise<boolean> | null) => void;
  setChild: (value: ChildProcessWithoutNullStreams | null) => void;
}

export type { AcpContentBlock, WorkerPromptInput };
