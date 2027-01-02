import { now } from "../../../../shared/clock.ts";
import { log } from "../../../../shared/log.ts";
import { errorMessage } from "../../../../shared/errors.ts";
import { messageText } from "../../../domain/notices/replies.ts";
import { SYSTEM_GROUP } from "../../../../shared/consts.ts";
import { AUTO_UPGRADE_BY, parseUpgradeReason } from "../../../domain/upgrades/version.ts";
import type { NoticeService } from "../notices/service.ts";
import type { RestartRecord, RestartRepository } from "../../ports/runtime.ts";

export class CloseRestartSlot {
  constructor(
    private readonly restartStore: RestartRepository,
    private readonly notices: NoticeService,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  async execute(): Promise<RestartRecord | null> {
    const req = this.restartStore.get();
    if (!req || req.status !== "stopping") return null;
    const at = now();
    req.status = "done";
    req.completedAt = at;
    this.restartStore.save(req);
    const waitedMs = Number(req.waitedMs ?? 0);
    const finished = Number(req.finishedJobs ?? 0);
    this.appendLog({ event: "restart-done", request: req.seq, waitedMs, finished });
    const parts = [
      `request ${req.seq}`,
      `waited ${Math.round(waitedMs / 1000)}s`,
      `finished ${finished}`,
    ];
    const upgrade = req.by === AUTO_UPGRADE_BY ? parseUpgradeReason(req.reason) : null;
    if (upgrade) parts.unshift(`v${upgrade.from} -> v${upgrade.to}`);
    else if (String(req.reason ?? "").trim()) parts.push(`reason ${String(req.reason).trim()}`);
    try {
      await this.notices.emit({
        head: messageText(upgrade ? "N1003" : "N1002", at),
        text: parts.join(" · "),
        group: SYSTEM_GROUP,
        at,
      });
    } catch (error) {
      log("warn", "restart-done-notice", errorMessage(error));
    }
    return req;
  }
}
