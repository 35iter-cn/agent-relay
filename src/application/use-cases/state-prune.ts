import { pruneOldFiles } from "../../infra/fs/retention.ts";
import { pruneHistory } from "../../infra/fs/loop-history.ts";
import { pruneStateDb } from "../../infra/sqlite/prune.ts";
import { THREAD_RETENTION_MS } from "../../infra/config/limits.ts";

const RETENTION_MS = 72 * 3_600_000;
const COMMAND_TTL_MS = 10 * 60_000;

export function createStatePrune(deps: any) {
  const { now, logDir, commandDir, loopHistoryDir, db, convs, adapter, log } = deps;

  function pruneLogs() {
    const logs = pruneOldFiles(logDir, RETENTION_MS, now());
    pruneOldFiles(commandDir, COMMAND_TTL_MS, now());
    const roundsHistory = pruneHistory(loopHistoryDir, now());
    const prunedJobs = pruneStateDb(db, now());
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
