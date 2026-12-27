import type { ProgressMark } from "../contracts/messaging.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log } from "../contracts/config.ts";
import type { JobRecord, JobStore } from "../contracts/runtime.ts";
import { ctxOf } from "../../domain/jobs/model.ts";
import { Job } from "../../domain/jobs/entity.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

export interface TurnProgressDeps {
  adapter: PlatformAdapter;
  isoNow: () => string;
  jobs: JobStore;
  log: Log;
}

export class TurnProgress {
  private readonly pending = new Map<unknown, Promise<unknown>>();
  constructor(private readonly deps: TurnProgressDeps) {}

  has(jobId: unknown): boolean {
    return this.pending.has(jobId);
  }

  startProgress(job: JobRecord): Promise<unknown> {
    const existing = this.pending.get(job.id);
    if (existing) return existing;
    const progressPromise: Promise<unknown> = Promise.resolve(
      this.deps.adapter.onProgress(ctxOf(job)),
    )
      .then((progress: ProgressMark | null) => {
        if (!progress) return null;
        const latest = this.deps.jobs.get(String(job.id)) ?? job;
        new Job(latest).markProgress(progress, this.deps.isoNow());
        this.deps.jobs.save(latest);
        return progress;
      })
      .catch((error) => {
        this.deps.log("warn", "progress", errorMessage(error));
        return null;
      });
    this.pending.set(job.id, progressPromise);
    void progressPromise;
    return progressPromise;
  }

  async clearProgress(job: JobRecord): Promise<void> {
    const pending = this.pending.get(job.id);
    if (pending) await pending.catch(() => null);
    this.pending.delete(job.id);
    const latest = this.deps.jobs.get(String(job.id)) ?? job;
    try {
      await this.deps.adapter.onProgressDone(ctxOf(latest));
    } catch (error) {
      this.deps.log("warn", "progress-done", errorMessage(error));
    }
    new Job(latest).dropProgress();
    this.deps.jobs.save(latest);
  }
}
