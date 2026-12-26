import type { JobRecord, JobStore } from "../contracts/runtime.ts";

export interface TurnStateDeps {
  appendLog: (record: Record<string, unknown>) => void;
  isoNow: () => string;
  jobs: JobStore;
  now: () => number;
}

export class TurnState {
  constructor(private readonly deps: TurnStateDeps) {}

  markTurnWaiting(job: JobRecord): void {
    job.waitingFirstFrame = true;
    job.turnWaitingAt = this.deps.now();
    this.deps.jobs.save(job);
    this.deps.appendLog({
      event: "turn_waiting",
      job: job.id,
      key: job.key,
      session: job.session,
    });
  }

  async markTurnStarted(job: JobRecord): Promise<void> {
    const wasWaiting = Boolean(job.waitingFirstFrame);
    job.waitingFirstFrame = false;
    job.turnStartedAt = this.deps.now();
    if (wasWaiting)
      this.deps.appendLog({
        event: "turn_start",
        job: job.id,
        key: job.key,
        session: job.session,
      });
    job.activity = { at: this.deps.now(), open: job.activity?.open ?? null };
    this.deps.jobs.save(job);
  }

  clearTurnWaiting(job: JobRecord): void {
    job.waitingFirstFrame = false;
    job.turnWaitingAt = null;
    this.deps.jobs.save(job);
  }
}
