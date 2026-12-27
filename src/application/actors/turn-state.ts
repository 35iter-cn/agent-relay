import type { JobRecord, JobStore } from "../contracts/runtime.ts";
import { Job } from "../../domain/jobs/entity.ts";

export interface TurnStateDeps {
  appendLog: (record: Record<string, unknown>) => void;
  isoNow: () => string;
  jobs: JobStore;
  now: () => number;
}

export class TurnState {
  constructor(private readonly deps: TurnStateDeps) {}

  markTurnWaiting(passed: JobRecord): void {
    const job = this.deps.jobs.get(String(passed.id)) ?? passed;
    new Job(job).waitForFrame(this.deps.now());
    this.deps.jobs.save(job);
    this.deps.appendLog({
      event: "turn_waiting",
      job: job.id,
      key: job.key,
      session: job.session,
    });
  }

  async markTurnStarted(passed: JobRecord): Promise<void> {
    const job = this.deps.jobs.get(String(passed.id)) ?? passed;
    const wasWaiting = Boolean(job.waitingFirstFrame);
    new Job(job).startFrames(this.deps.now());
    if (wasWaiting)
      this.deps.appendLog({
        event: "turn_start",
        job: job.id,
        key: job.key,
        session: job.session,
      });
    this.deps.jobs.save(job);
  }

  clearTurnWaiting(passed: JobRecord): void {
    const job = this.deps.jobs.get(String(passed.id)) ?? passed;
    new Job(job).clearWaiting();
    this.deps.jobs.save(job);
  }
}
