import type { JobRecord, StallTimerMap } from "../contracts/runtime.ts";
import type { Notice } from "../../domain/notices/types.ts";
import type { Log } from "../contracts/config.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import type { LoopHealth } from "./turn-loop-health.ts";
import type { StallWatch } from "./turn-stall-watch.ts";

export interface WatchDeps {
  loop: LoopHealth;
  stall: StallWatch;
  stallTimers: StallTimerMap;
  timings: Record<string, number>;
  log: Log;
}

export class TurnWatch {
  constructor(private readonly deps: WatchDeps) {}

  checkStall(job: JobRecord): Promise<Notice | null> {
    return this.deps.stall.checkStall(job);
  }

  checkLoopHealth(job: JobRecord): Promise<string | null> {
    return this.deps.loop.checkLoopHealth(job);
  }

  armStallTimer(job: JobRecord, key: string): void {
    const timer = setInterval(() => {
      this.checkStall(job)
        .then(() => this.checkLoopHealth(job))
        .catch((error) => this.deps.log("warn", "stall", errorMessage(error)));
    }, this.deps.timings.checkMs);
    timer.unref?.();
    this.deps.stallTimers.set(key, timer);
  }

  disarmStallTimer(key: string): void {
    clearInterval(this.deps.stallTimers.get(key));
    this.deps.stallTimers.delete(key);
  }
}
