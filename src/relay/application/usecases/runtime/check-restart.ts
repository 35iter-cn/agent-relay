import { now, type Timers } from "../../../../shared/clock.ts";
import { log } from "../../../../shared/log.ts";
import { errorMessage } from "../../../../shared/errors.ts";
import { messageText } from "../../../domain/notices/replies.ts";
import { SYSTEM_GROUP } from "../../../../shared/consts.ts";
import { RESTART_EXIT_CODE, RESTART_EXIT_DELAY_MS } from "../../../../shared/limits.ts";
import type { NoticeService } from "../notices/service.ts";
import type { TurnCatalog } from "../turns/catalog.ts";
import type { RestartRepository } from "../../ports/runtime.ts";
import type { GetRestartActivity } from "./get-restart-activity.ts";

export class CheckRestart {
  constructor(
    private readonly restartStore: RestartRepository,
    private readonly restartActivity: GetRestartActivity,
    private readonly turnCatalog: TurnCatalog,
    private readonly timers: Timers,
    private readonly exitProcess: (code: number) => void,
    private readonly appendLog: (record: Record<string, unknown>) => void,
    private readonly notices: NoticeService,
  ) {}

  async execute(): Promise<string | null> {
    const req = this.restartStore.get();
    if (!req || req.status !== "pending") return null;
    const at = now();
    if (req.deadlineAt != null && at >= req.deadlineAt) {
      req.status = "expired";
      req.waitedMs = at - req.requestedAt;
      this.restartStore.save(req);
      this.appendLog({ event: "restart-expired", request: req.seq, waitedMs: req.waitedMs });
      try {
        await this.notices.emit({
          head: messageText("E6001", at),
          group: SYSTEM_GROUP,
          at,
        });
      } catch (error) {
        log("warn", "restart-notice", errorMessage(error));
      }
      return "expired";
    }
    const busy = this.restartActivity.execute();
    const fresh = busy.fresh ?? 0;
    if (busy.active > 0 || fresh > 0) return null;
    req.status = "stopping";
    req.startedAt = at;
    req.waitedMs = at - req.requestedAt;
    req.finishedJobs = this.turnCatalog.finishedSince(req.requestedAt);
    this.restartStore.save(req);
    this.appendLog({
      event: "restart-stopping",
      request: req.seq,
      waitedMs: req.waitedMs,
      finished: req.finishedJobs,
    });
    const timer = this.timers.setTimeout(() => {
      this.appendLog({ event: "restart-exit", request: req.seq });
      this.exitProcess(RESTART_EXIT_CODE);
    }, RESTART_EXIT_DELAY_MS);
    timer.unref?.();
    return "stopping";
  }
}
