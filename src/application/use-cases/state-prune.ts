import type { AppendLog, BoolCallback, ConversationStore, IsoNow, JobStore, KeyBusy, JobCallback, JobDelivery, JobVoidCallback, LatestJobLookup, LoopStore, MapOps, MetaStore, NoticeRepositoryPort, Now, PoolRegistry, RunningSet, RuntimeMap, SeenStore, WorkerRegistry, LooseRecord, RuntimeCallback } from "../contracts/runtime.ts";
import type { ApplicationServices } from "../contracts/services.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log, RelayConfig } from "../contracts/config.ts";
import { THREAD_RETENTION_MS } from "../../application/shared/limits.ts";

const RETENTION_MS = 72 * 3_600_000;
const COMMAND_TTL_MS = 10 * 60_000;

export interface StatePruneDeps {
  adapter: PlatformAdapter;
  commandDir: string;
  convs: ConversationStore;
  db: unknown;
  log: Log;
  logDir: string;
  loopHistoryDir: string;
  now: () => number;
  services: ApplicationServices;
}

export function createStatePrune(deps: StatePruneDeps) {
  const { services, now, logDir, commandDir, loopHistoryDir, db, convs, adapter, log } = deps;

  function pruneLogs() {
    const logs = services.pruneOldFiles(logDir, RETENTION_MS, now());
    services.pruneOldFiles(commandDir, COMMAND_TTL_MS, now());
    const roundsHistory = services.pruneHistory(loopHistoryDir, now());
    const prunedJobs = services.pruneStateDb(db, now());
    const prunedConvs = convs.prune(now(), THREAD_RETENTION_MS);
    if (prunedConvs.dropped > 0 || prunedConvs.threads > 0) {
      log("info", "convs-pruned", `dropped=${prunedConvs.dropped}`, `threadSpeak=${prunedConvs.threads}`);
    }
    try {
      const pruned = adapter.prune();
      if (pruned && typeof pruned.catch === "function") pruned.catch((error: any) => log("warn", "prune", String(error?.message ?? error)));
    } catch (error: any) {
      log("warn", "prune", String(error?.message ?? error));
    }
    return { logs, jobs: prunedJobs, roundsHistory };
  }

  return { pruneLogs };
}
