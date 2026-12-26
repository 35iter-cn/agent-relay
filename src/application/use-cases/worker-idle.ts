import type { WorkersDeps } from "../contracts/workers-deps.ts";
import type { JobRecord } from "../contracts/runtime.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

export function createWorkerIdle(input: WorkersDeps, hooks: { sweepPoolAge: () => void }) {
  const {
    mapGet,
    mapSet,
    mapDelete,
    idleTimers,
    syntheticBuffers,
    workerIdleMs,
    probe,
    keyIsBusy,
    workers,
    children,
    poolByKey,
    pools,
    appendLog,
    log,
    sessionDelivery,
    sessionJobHandlers,
  } = input;
  const { sweepPoolAge } = hooks;

  function clearIdleTimer(key: string, job: JobRecord | null = null): void {
    const timer = mapGet(idleTimers, key, job);
    if (timer) clearTimeout(timer);
    mapDelete(idleTimers, key, job);
  }

  function clearSyntheticBuffer(key: string): void {
    const buf = syntheticBuffers.get(key);
    if (buf?.timer) clearTimeout(buf.timer);
    syntheticBuffers.delete(key);
  }

  function scheduleIdleClose(key: string): void {
    clearIdleTimer(key);
    const timer = setTimeout(async () => {
      mapDelete(idleTimers, key);
      const probed = await probe(key).catch(() => ({ kind: "stale", pending: 0 }));
      if (probed.kind === "busy") return scheduleIdleClose(key);
      if (keyIsBusy(key)) return scheduleIdleClose(key);
      const worker = mapGet(workers, key);
      if (!worker) return;
      mapDelete(workers, key);
      mapDelete(children, key);
      const binding = mapGet(poolByKey, key);
      if (binding) {
        const pool = pools.get(binding.poolId);
        const closed = await pool?.closeSession(binding.sessionId);
        appendLog({
          event: "pool-slot-close",
          key,
          poolId: binding.poolId,
          sessionId: binding.sessionId,
          closed: Boolean(closed?.closed),
          supported: Boolean(closed?.supported),
        });
        mapDelete(poolByKey, key);
        sweepPoolAge();
      } else {
        worker.close().catch((error) => log("warn", "idle-close", errorMessage(error)));
      }
      sessionDelivery.get(key)?.off?.();
      sessionDelivery.delete(key);
      sessionJobHandlers.delete(key);
      clearSyntheticBuffer(key);
    }, workerIdleMs);
    timer.unref?.();
    mapSet(idleTimers, key, timer);
  }

  return { clearIdleTimer, clearSyntheticBuffer, scheduleIdleClose };
}
