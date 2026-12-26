import type { WorkerHandle } from "../../application/contracts/runtime.ts";

export interface OpencodeManagerApiContext {
  id: string;
  proc: { pid?: number; kill(signal?: NodeJS.Signals | number): unknown } | null;
  url: string | null;
  exited: { code: number | null; signal: string | null } | null;
  busy: () => boolean;
  stderr: string;
  newSessionId: () => string;
  open: (opts?: {
    sessionId?: string | null;
    resumeSessionId?: string | null;
    key?: unknown;
    title?: string | null;
  }) => Promise<{ sessionId: string; managerId: string }>;
  sessionWorker: (
    sessionId?: string | null,
    key?: unknown,
    opts?: { resumeSessionId?: string | null; title?: string | null },
  ) => WorkerHandle;
  stopServer: (reason?: string) => Promise<void>;
}

export interface OpencodeManagerApi {
  id: string;
  kind: string;
  readonly pid: number | null;
  readonly url: string | null;
  exited: () => { code: number | null; signal: string | null } | null;
  busy: () => boolean;
  stderrTail: (limit?: number) => string;
  newSessionId: () => string;
  open: OpencodeManagerApiContext["open"];
  sessionWorker: OpencodeManagerApiContext["sessionWorker"];
  close: () => Promise<void>;
}

export function createOpencodeManagerApi(ctx: OpencodeManagerApiContext): OpencodeManagerApi {
  return {
    id: ctx.id,
    kind: "opencode",
    get pid() {
      return ctx.proc?.pid ?? null;
    },
    get url() {
      return ctx.url;
    },
    exited: () => ctx.exited,
    busy: ctx.busy,
    stderrTail: (limit: number = 1024) => ctx.stderr.slice(-limit),
    newSessionId: ctx.newSessionId,
    open: ctx.open,
    sessionWorker: ctx.sessionWorker,
    close: () => ctx.stopServer("closed"),
  };
}
