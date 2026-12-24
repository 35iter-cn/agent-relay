import type { WorkersDeps } from "../contracts/workers-deps.ts";

export function createWorkerPools(input: WorkersDeps) {
  const { deps, pools, log, appendLog, now } = input;

function workerFactoryFor(kind: any) {
  if (deps.workerFactory) return deps.workerFactory;
  if (typeof deps.workerFactoryForKind === "function") return deps.workerFactoryForKind({ kind });
  throw new Error(`worker factory not configured: ${kind}`);
}

function poolFactoryFor(kind: any) {
  if (typeof deps.poolFactoryForKind === "function") return deps.poolFactoryForKind({ kind });
  throw new Error(`pool factory not configured: ${kind}`);
}

function sweepPoolAge() {
  for (const [poolId, pool] of [...pools.entries()]) {
    if (pool.slots.size === 0) {
      pool.close().catch((error: any) => log("warn", "pool-close", String(error?.message ?? error)));
      pools.delete(poolId);
      continue;
    }
    if (now() - pool.openedAt > pool.maxAgeMs && !pool.busy()) {
      pools.delete(poolId);
      appendLog({ event: "pool-recycle", poolId, slots: pool.slots.size });
      pool.recycle().catch((error: any) => log("warn", "pool-recycle", String(error?.message ?? error)));
    }
  }
}

function findPoolWithSlot(kind: any, bin: any) {
  for (const pool of pools.values()) {
    // Same kind is not enough: two bots may run the same harness from different binaries.
    if (pool.kind !== kind || pool.bin !== bin) continue;
    if (pool.exited()) continue;
    if (pool.slots.size < pool.maxSessions) return pool;
  }
  return null;
}

  return { workerFactoryFor, poolFactoryFor, sweepPoolAge, findPoolWithSlot };
}
