import type { Job as JobShape, JobLease, JobStatus } from "./types.ts";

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
  waitFor?: string | null;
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

  fail({
    error,
    code,
    loopRoundStatus,
    answer,
    at,
  }: {
    error: string;
    code?: string;
    loopRoundStatus?: string | null;
    answer?: string | null;
    at: string;
  }): T {
    this.record.status = "failed";
    this.record.error = error;
    if (code !== undefined) this.record.code = code;
    if (loopRoundStatus !== undefined) this.record.loopRoundStatus = loopRoundStatus;
    if (answer !== undefined) this.record.answer = answer;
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

  defer({ retryAt, at }: { retryAt: string; at: string }): T {
    this.record.status = "queued";
    delete this.record.waitFor;
    this.record.attempts = Number(this.record.attempts ?? 0) + 1;
    this.record.retryAt = retryAt;
    this.record.lease = null;
    this.record.updatedAt = at;
    return this.record;
  }

  interrupt({ scheduled, at }: { scheduled: boolean; at: string }): T {
    this.record.status = scheduled ? "cancelled" : "interrupted";
    if (scheduled) this.record.error = "interrupted";
    this.record.lease = null;
    this.record.answer = undefined;
    this.record.progress = null;
    this.record.updatedAt = at;
    return this.record;
  }

  endRound({
    status,
    code,
    raw,
    at,
  }: {
    status: JobStatus;
    code: string;
    raw: string | null;
    at: string;
  }): T {
    this.record.status = status;
    this.record.answer = null;
    this.record.raw = raw;
    if (code) this.record.code = code;
    this.record.lease = null;
    this.record.loopOutput = null;
    this.record.loopRoundStatus = status;
    this.record.updatedAt = at;
    return this.record;
  }

  applyResult({
    status,
    answer,
    raw,
    code,
    loop,
    error,
    at,
  }: {
    status: JobStatus;
    answer: string | null;
    raw: string | null;
    code?: string | null;
    loop?: { output: string | null; roundStatus: JobStatus } | null;
    error?: string | null;
    at: string;
  }): T {
    this.record.status = status;
    this.record.answer = answer;
    this.record.raw = raw;
    if (code) this.record.code = code;
    if (error !== undefined) this.record.error = error;
    this.record.lease = null;
    if (loop) {
      this.record.loopOutput = loop.output;
      this.record.loopRoundStatus = loop.roundStatus;
    }
    this.record.updatedAt = at;
    return this.record;
  }

  markQueued(at?: string): T {
    this.record.status = "queued";
    if (at !== undefined) this.record.updatedAt = at;
    return this.record;
  }

  retryDelivery({ deliveryRetryAt, at }: { deliveryRetryAt: string; at?: string }): T {
    this.record.status = "retrying";
    this.record.deliveryRetryAt = deliveryRetryAt;
    if (at !== undefined) this.record.updatedAt = at;
    return this.record;
  }

  settleDelivery({
    at,
    noop,
    keepFailed,
  }: {
    at?: string;
    noop?: boolean;
    keepFailed?: boolean;
  }): T {
    if (!(keepFailed && this.record.status === "failed")) this.record.status = "done";
    this.record.answer = undefined;
    if (noop) this.record.noop = true;
    if (at !== undefined) this.record.updatedAt = at;
    return this.record;
  }

  resumeDelivery(at?: string): T {
    this.record.status = "answered";
    if (at !== undefined) this.record.updatedAt = at;
    return this.record;
  }

  clearPending(): T {
    this.record.answer = null;
    this.record.progress = null;
    return this.record;
  }

  markQuiet({ at }: { at: string }): T {
    this.record.status = "done";
    this.record.noop = true;
    this.record.updatedAt = at;
    return this.record;
  }

  markNoticeSent(): T {
    this.record.noticeSent = true;
    return this.record;
  }

  redeliver({ at }: { at: string }): T {
    this.record.status = "answered";
    this.record.error = null;
    this.record.deliveryAttempts = 0;
    this.record.updatedAt = at;
    return this.record;
  }

  releaseWait({ at }: { at: string }): T {
    delete this.record.waitFor;
    this.record.updatedAt = at;
    return this.record;
  }

  markEmptyRetry({ at }: { at: string }): T {
    this.record.emptyRetryAt = at;
    this.record.updatedAt = at;
    return this.record;
  }

  markProgress(progress: unknown, at: string): T {
    this.record.progress = progress;
    this.record.updatedAt = at;
    return this.record;
  }

  dropProgress(): T {
    this.record.progress = null;
    return this.record;
  }

  noteError(error: string): T {
    this.record.error = error;
    return this.record;
  }
}
