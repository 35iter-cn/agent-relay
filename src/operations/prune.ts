import { pruneOldFiles } from "../infra/fs/retention.ts";
import { log } from "../shared/log.ts";
import { errorMessage } from "../shared/errors.ts";
import type { ChatPlatform } from "../shared/messaging.ts";

const LOG_RETENTION_MS = 72 * 3_600_000;
const COMMAND_TTL_MS = 10 * 60_000;

export class PruneFiles {
  constructor(
    private readonly logDir: string,
    private readonly commandDir: string,
    private readonly now: () => number,
    private readonly platform: ChatPlatform,
  ) {}

  execute(): string[] {
    return pruneRuntimeFiles({
      logDir: this.logDir,
      commandDir: this.commandDir,
      now: this.now,
      pruneUploads: () => this.platform.prune(),
    });
  }
}

export function pruneRuntimeFiles({
  logDir,
  commandDir,
  now,
  pruneUploads,
}: {
  logDir: string;
  commandDir: string;
  now: () => number;
  pruneUploads: () => Promise<void> | void;
}): string[] {
  const removed = pruneOldFiles(logDir, LOG_RETENTION_MS, now());
  pruneOldFiles(commandDir, COMMAND_TTL_MS, now());
  try {
    const pruned = pruneUploads();
    if (pruned && typeof (pruned as Promise<unknown>).catch === "function")
      (pruned as Promise<unknown>).catch((error) => log("warn", "prune", errorMessage(error)));
  } catch (error) {
    log("warn", "prune", errorMessage(error));
  }
  return removed;
}
