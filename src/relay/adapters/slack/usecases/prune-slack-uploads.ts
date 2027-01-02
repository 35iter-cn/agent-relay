import { log } from "../../../../shared/log.ts";
import { errorMessage } from "../../../../shared/errors.ts";
import { pruneUploads } from "../uploads.ts";
import type { SlackWorkspace } from "../workspace.ts";

export class PruneSlackUploads {
  constructor(private readonly slackWorkspace: SlackWorkspace) {}

  execute(): void {
    try {
      pruneUploads(this.slackWorkspace.relayConfig.uploadsDir);
    } catch (error) {
      log("warn", "prune", errorMessage(error));
    }
  }
}
