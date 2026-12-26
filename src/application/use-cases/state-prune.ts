import type { ConversationStore } from "../contracts/runtime.ts";
import type { StatePrunePort } from "../contracts/state-prune.ts";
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
  log: Log;
  logDir: string;
  loopHistoryDir: string;
  now: () => number;
  prune: StatePrunePort;
  threadRetentionMs?: number;
}

export class StatePrune {
  constructor(private readonly deps: StatePruneDeps) {}

  pruneLogs(): { logs: string[]; jobs: number; roundsHistory: number } {
    const { prune, now, logDir, commandDir, loopHistoryDir, convs, adapter, log } = this.deps;
    const retentionMs = Number.isFinite(this.deps.threadRetentionMs)
      ? Number(this.deps.threadRetentionMs)
      : THREAD_RETENTION_MS;
    const logs = prune.pruneOldFiles(logDir, RETENTION_MS, now());
    prune.pruneOldFiles(commandDir, COMMAND_TTL_MS, now());
    const roundsHistory = prune.pruneHistory(loopHistoryDir, now());
    const prunedJobs = prune.pruneStateDb(now());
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
}
