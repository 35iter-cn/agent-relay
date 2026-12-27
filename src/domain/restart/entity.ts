import type { RestartRecord } from "./types.ts";

export class Restart<T extends RestartRecord = RestartRecord> {
  constructor(readonly record: T) {}

  cancel({ by, at }: { by: string; at: string }): T {
    this.record.status = "cancelled";
    this.record.cancelledAt = at;
    this.record.cancelledBy = String(by ?? "");
    return this.record;
  }

  expire({ waitedMs }: { waitedMs: number }): T {
    this.record.status = "expired";
    this.record.waitedMs = waitedMs;
    return this.record;
  }

  beginStopping({
    startedAt,
    waitedMs,
    finishedJobs,
  }: {
    startedAt: string;
    waitedMs: number;
    finishedJobs: number;
  }): T {
    this.record.status = "stopping";
    this.record.startedAt = startedAt;
    this.record.waitedMs = waitedMs;
    this.record.finishedJobs = finishedJobs;
    return this.record;
  }

  complete(at: string): T {
    this.record.status = "done";
    this.record.completedAt = at;
    return this.record;
  }
}
