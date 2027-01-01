import type { JobRecord } from "../contracts/runtime.ts";
import type { RowAddress } from "../contracts/types.ts";
import type { WorkerRuntimePort, WorkerSessionRepository } from "../contracts/worker-runtime.ts";

export interface WorkerRuntimeDeps {
  sessions: WorkerSessionRepository;
  workerEnv: () => Record<string, string>;
}

export class WorkerRuntime implements WorkerRuntimePort {
  constructor(private readonly deps: WorkerRuntimeDeps) {}

  rowIdentityFor(job: JobRecord | null | undefined, key: string): RowAddress {
    return this.deps.sessions.addressFor(job, key);
  }

  recordHarnessSession(
    key: string,
    sessionId: string | null | undefined,
    jobId?: unknown,
  ): boolean {
    return this.deps.sessions.recordHarnessSession(key, sessionId, jobId);
  }

  workerEnv(): Record<string, string> {
    return this.deps.workerEnv();
  }
}
