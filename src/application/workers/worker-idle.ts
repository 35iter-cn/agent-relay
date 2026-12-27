import type { WorkersDeps } from "../contracts/workers-deps.ts";
import type { JobRecord } from "../contracts/runtime.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

export class WorkerIdleController {
  constructor(private readonly input: WorkersDeps) {}

  clearIdleTimer = (key: string, job: JobRecord | null = null): void => {
    const { runtime, timers } = this.input;
    const timer = runtime.idleTimerFor(key, job);
    if (timer) timers.clearTimeout(timer);
    runtime.dropIdleTimer(key, job);
  };

  clearSyntheticBuffer = (key: string): void => {
    const { runtime, timers } = this.input;
    const buf = runtime.syntheticFor(key);
    if (buf?.timer) timers.clearTimeout(buf.timer);
    runtime.dropSynthetic(key);
  };

  scheduleIdleClose = (key: string): void => {
    const { workerIdleMs, timers, probe, keyIsBusy, runtime, log } = this.input;
    this.clearIdleTimer(key);
    const timer = timers.setTimeout(async () => {
      runtime.dropIdleTimer(key);
      const probed = await probe(key).catch(() => ({ kind: "stale", pending: 0 }));
      if (probed.kind === "busy") return this.scheduleIdleClose(key);
      if (keyIsBusy(key)) return this.scheduleIdleClose(key);
      const worker = runtime.workerFor(key);
      if (!worker) return;
      runtime.dropWorker(key);
      runtime.dropChild(key);
      worker.close().catch((error) => log("warn", "idle-close", errorMessage(error)));
      runtime.deliveryFor(key)?.off?.();
      runtime.dropDelivery(key);
      runtime.clearHandler(key);
      this.clearSyntheticBuffer(key);
    }, workerIdleMs);
    timer.unref?.();
    runtime.setIdleTimer(key, timer);
  };
}
