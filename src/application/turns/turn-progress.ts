import type { ProgressMark } from "../contracts/messaging.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log } from "../contracts/config.ts";
import type { JobRecord, JobStore, ProgressPromises } from "../contracts/runtime.ts";
import { ctxOf } from "../../domain/jobs/model.ts";
import { Job } from "../../domain/jobs/entity.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

export interface TurnProgressDeps {
  adapter: PlatformAdapter;
  isoNow: () => string;
  jobs: JobStore;
  log: Log;
  progressPromises: ProgressPromises;
}

export class TurnProgress {
  constructor(private readonly deps: TurnProgressDeps) {}

  startProgress(job: JobRecord): Promise<unknown> {
    const existing = this.deps.progressPromises.get(job.id);
    if (existing) return existing;
    const progressPromise: Promise<unknown> = Promise.resolve(
      this.deps.adapter.onProgress(ctxOf(job)),
    )
      .then((progress: ProgressMark | null) => {
        if (!progress) return null;
        new Job(job).markProgress(progress, this.deps.isoNow());
        this.deps.jobs.save(job);
        return progress;
      })
      .catch((error) => {
        this.deps.log("warn", "progress", errorMessage(error));
        return null;
      });
    this.deps.progressPromises.set(job.id, progressPromise);
    void progressPromise;
    return progressPromise;
  }

  async clearProgress(job: JobRecord): Promise<void> {
    const pending = this.deps.progressPromises.get(job.id);
    if (pending) await pending.catch(() => null);
    this.deps.progressPromises.delete(job.id);
    try {
      await this.deps.adapter.onProgressDone(ctxOf(job));
    } catch (error) {
      this.deps.log("warn", "progress-done", errorMessage(error));
    }
    new Job(job).dropProgress();
    this.deps.jobs.save(job);
  }
}
