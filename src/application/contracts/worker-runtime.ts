import type { JobRecord } from "./runtime.ts";
import type { RowAddress } from "./types.ts";

export interface WorkerSessionRepository {
  addressFor(job: JobRecord | null | undefined, key: string): RowAddress;
  recordHarnessSession(key: string, sessionId: string | null | undefined, jobId?: unknown): boolean;
}

export interface WorkerRuntimePort {
  rowIdentityFor(job: JobRecord | null | undefined, key: string): RowAddress;
  recordHarnessSession(key: string, sessionId: string | null | undefined, jobId?: unknown): boolean;
  workerEnv(): Record<string, string>;
}
