import type { StatePrunePort } from "../contracts/state-prune.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import { log } from "../shared/log.ts";

import { errorMessage } from "../../domain/shared/errors.ts";

const RETENTION_MS = 72 * 3_600_000;
const COMMAND_TTL_MS = 10 * 60_000;

export interface StatePruneDeps {
  adapter: PlatformAdapter;
  commandDir: string;
  logDir: string;
  now: () => number;
  prune: StatePrunePort;
}

/** File TTLs only: the data-layer cleanup (jobs retention/cap, conversation threads, JSONL ledger) retired
 * with P-8 — history is kept; deletion happens exclusively at explicit roots, cascading along ownership. */
export class StatePrune {
  constructor(private readonly deps: StatePruneDeps) {}

  pruneLogs(): string[] {
    const { prune, now, logDir, commandDir, adapter } = this.deps;
    const logs = prune.pruneOldFiles(logDir, RETENTION_MS, now());
    prune.pruneOldFiles(commandDir, COMMAND_TTL_MS, now());
    try {
      const pruned = adapter.prune();
      if (pruned && typeof pruned.catch === "function")
        pruned.catch((error) => log("warn", "prune", errorMessage(error)));
    } catch (error) {
      log("warn", "prune", errorMessage(error));
    }
    return logs;
  }
}
