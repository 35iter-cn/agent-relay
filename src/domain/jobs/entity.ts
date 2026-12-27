import type { Job as JobShape, JobLease } from "./types.ts";

export interface JobRuntimeExtras {
  instanceId?: string;
  code?: string;
  retryAt?: string | null;
  deliveryAttempts?: number;
  deliveryFailedAt?: string | null;
  deliveryError?: string | null;
  deliveryRetryAt?: string | null;
  noticeSent?: boolean;
  steers?: Array<{
    ts: number | string;
    messageId: string | null;
    at: string | null;
    text: string;
    chars: number;
    disposition: string;
    consumed: boolean;
    kind?: string;
  }>;
  loopOutput?: string | null;
  loopRoundStatus?: string | null;
  raw?: string | null;
  noop?: boolean;
}

export type JobAggregateShape = JobShape & JobRuntimeExtras;

export class Job<T extends JobAggregateShape = JobAggregateShape> {
  constructor(readonly record: T) {}

  start({ instanceId, startedAt, at }: { instanceId: string; startedAt: number; at: string }): T {
    this.record.status = "running";
    this.record.instanceId = instanceId;
    this.record.retryAt = null;
    this.record.lease = { pid: null, startTicks: null, startedAt };
    this.record.updatedAt = at;
    return this.record;
  }

  fail({ error, code, at }: { error: string; code?: string; at: string }): T {
    this.record.status = "failed";
    this.record.error = error;
    if (code !== undefined) this.record.code = code;
    this.record.updatedAt = at;
    return this.record;
  }

  cancel({ error = "cancelled", at }: { error?: string; at: string }): T {
    this.record.status = "cancelled";
    this.record.error = error;
    this.record.updatedAt = at;
    return this.record;
  }

  addSteer(steer: NonNullable<JobRuntimeExtras["steers"]>[number]): T {
    this.record.steers = [...(this.record.steers ?? []), steer];
    return this.record;
  }

  markDelivered({ at, answer }: { at: string; answer?: string | null }): T {
    this.record.status = "done";
    if (answer !== undefined) this.record.answer = answer;
    this.record.lease = null;
    this.record.updatedAt = at;
    return this.record;
  }

  bindLease(lease: JobLease | null): T {
    this.record.lease = lease;
    return this.record;
  }
}
