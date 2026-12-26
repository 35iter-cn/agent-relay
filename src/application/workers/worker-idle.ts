import type { WorkersDeps } from "../contracts/workers-deps.ts";
import type { JobRecord } from "../contracts/runtime.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

export class WorkerIdleController {
  constructor(private readonly input: WorkersDeps) {}

  clearIdleTimer = (key: string, job: JobRecord | null = null): void => {
    const { mapGet, mapDelete, idleTimers } = this.input;
    const timer = mapGet(idleTimers, key, job);
    if (timer) clearTimeout(timer);
    mapDelete(idleTimers, key, job);
  };

  clearSyntheticBuffer = (key: string): void => {
    const { syntheticBuffers } = this.input;
    const buf = syntheticBuffers.get(key);
    if (buf?.timer) clearTimeout(buf.timer);
    syntheticBuffers.delete(key);
  };

  scheduleIdleClose = (key: string): void => {
    const {
      mapGet,
      mapSet,
      mapDelete,
      idleTimers,
      workerIdleMs,
      probe,
      keyIsBusy,
      workers,
      children,
      log,
      sessionDelivery,
      sessionJobHandlers,
    } = this.input;
    this.clearIdleTimer(key);
    const timer = setTimeout(async () => {
      mapDelete(idleTimers, key);
      const probed = await probe(key).catch(() => ({ kind: "stale", pending: 0 }));
      if (probed.kind === "busy") return this.scheduleIdleClose(key);
      if (keyIsBusy(key)) return this.scheduleIdleClose(key);
      const worker = mapGet(workers, key);
      if (!worker) return;
      mapDelete(workers, key);
      mapDelete(children, key);
      worker.close().catch((error) => log("warn", "idle-close", errorMessage(error)));
      sessionDelivery.get(key)?.off?.();
      sessionDelivery.delete(key);
      sessionJobHandlers.delete(key);
      this.clearSyntheticBuffer(key);
    }, workerIdleMs);
    timer.unref?.();
    mapSet(idleTimers, key, timer);
  };
}

export function createWorkerIdle(input: WorkersDeps): WorkerIdleController {
  return new WorkerIdleController(input);
}
