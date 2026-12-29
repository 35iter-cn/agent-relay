import type { JobInboundRecord, JobRecord, TurnInbound } from "./runtime.ts";
import type { RowAddress } from "./types.ts";

export interface WorkerSessionRepository {
  addressFor(job: JobRecord | null | undefined, key: string): RowAddress;
  recordHarnessSession(key: string, sessionId: string | null | undefined, jobId?: unknown): boolean;
}

export interface WorkerRuntimePort {
  rowIdentityFor(job: JobRecord | null | undefined, key: string): RowAddress;
  recordHarnessSession(key: string, sessionId: string | null | undefined, jobId?: unknown): boolean;
  workerEnv(
    key: unknown,
    chain: number,
    botId: string,
    inbound: TurnInbound | JobInboundRecord | null | undefined,
    identity?: RowAddress,
  ): Record<string, string>;
}
