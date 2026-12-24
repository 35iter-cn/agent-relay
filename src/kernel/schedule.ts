import { createScheduler } from "./scheduler.ts";
import { createLoopRunner } from "./loop-runner.ts";

export function createSchedule(deps: any) {
  return { ...createScheduler(deps), ...createLoopRunner(deps) };
}
