import type { PruneOldFiles } from "../../ports/files.ts";
import { log } from "../../../shared/log.ts";
import { errorMessage } from "../../../shared/errors.ts";
import type { PruneSlackUploads } from "../../ports/slack.ts";
import { now } from "../../../shared/clock.ts";

const LOG_RETENTION_MS = 72 * 3_600_000;
const COMMAND_TTL_MS = 10 * 60_000;

export class PruneFiles {
  constructor(
    private readonly logDir: string,
    private readonly commandDir: string,
    private readonly pruneSlackUploads: PruneSlackUploads,
    private readonly pruneOldFiles: PruneOldFiles,
  ) {}

  execute(): string[] {
    const removed = this.pruneOldFiles(this.logDir, LOG_RETENTION_MS, now());
    this.pruneOldFiles(this.commandDir, COMMAND_TTL_MS, now());
    try {
      const pruned = this.pruneSlackUploads.execute();
      if (pruned && typeof (pruned as Promise<unknown>).catch === "function")
        (pruned as Promise<unknown>).catch((error) => log("warn", "prune", errorMessage(error)));
    } catch (error) {
      log("warn", "prune", errorMessage(error));
    }
    return removed;
  }
}
