import type { ConversationStore } from "../contracts/runtime.ts";
import type { ApplicationServices } from "../contracts/services.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log } from "../contracts/config.ts";
import { THREAD_RETENTION_MS } from "../../application/shared/limits.ts";

import { errorMessage } from "../../domain/shared/errors.ts";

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
  threadRetentionMs?: number;
}

export function createStatePrune(deps: StatePruneDeps) {
  const { services, now, logDir, commandDir, loopHistoryDir, db, convs, adapter, log } = deps;
  const retentionMs = Number.isFinite(deps.threadRetentionMs)
    ? Number(deps.threadRetentionMs)
    : THREAD_RETENTION_MS;

  function pruneLogs() {
    const logs = services.pruneOldFiles(logDir, RETENTION_MS, now());
    services.pruneOldFiles(commandDir, COMMAND_TTL_MS, now());
    const roundsHistory = services.pruneHistory(loopHistoryDir, now());
    const prunedJobs = services.pruneStateDb(db, now());
    const prunedConvs = convs.prune(now(), retentionMs);
    if (prunedConvs.dropped > 0 || prunedConvs.threads > 0) {
      log(
        "info",
        "convs-pruned",
        `dropped=${prunedConvs.dropped}`,
        `threadSpeak=${prunedConvs.threads}`,
      );
    }
    try {
      const pruned = adapter.prune();
      if (pruned && typeof pruned.catch === "function")
        pruned.catch((error) => log("warn", "prune", errorMessage(error)));
    } catch (error) {
      log("warn", "prune", errorMessage(error));
    }
    return { logs, jobs: prunedJobs, roundsHistory };
  }

  return { pruneLogs };
}
