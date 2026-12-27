import type { JobInboundRecord, JobRecord, TurnInbound, WorkerHandle } from "./runtime.ts";

export interface WorkerPort {
  acquireWorker(
    key: string,
    session: string,
    chain: number,
    inbound?: TurnInbound | JobInboundRecord | null,
    job?: JobRecord | null,
  ): Promise<WorkerHandle>;
  rememberDeliveryCtx(key: string, inbound: JobInboundRecord | null | undefined): void;
  scheduleIdleClose(key: string): void;
  clearSyntheticBuffer(key: string): void;
}
