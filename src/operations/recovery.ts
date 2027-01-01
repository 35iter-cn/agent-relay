import { log } from "../shared/log.ts";
import { errorMessage } from "../shared/errors.ts";
import { messageText } from "../notices/replies.ts";
import { SYSTEM_GROUP } from "../shared/consts.ts";
import { shouldAnnounceBoot } from "../shared/boot.ts";
import type { MetaStore } from "../infra/meta.ts";
import type { NoticeService } from "../notices/service.ts";
import type { TurnService } from "../turns/service.ts";
import type { LoopService } from "../loops/service.ts";
import type { RestartService } from "./restart.ts";

export interface RecoveryDeps {
  turns: TurnService;
  loops: LoopService;
  restart: RestartService;
  notices: NoticeService;
  meta: MetaStore;
  now: () => number;
  appendLog: (record: Record<string, unknown>) => void;
  bootId: () => string | null;
  bootNotice?: boolean;
}

export class Recovery {
  constructor(private readonly deps: RecoveryDeps) {}

  pauseLegacySchedules(): number {
    const legacy = this.deps.loops
      .list()
      .filter((loop) => loop.state === "armed" && !String(loop.cron ?? "").trim());
    if (!legacy.length) return 0;
    for (const loop of legacy) {
      this.deps.loops.setState(loop.id, "paused");
      void this.deps.notices
        .emit({
          head: messageText("N2001", this.deps.now()),
          text: loop.id,
          group: SYSTEM_GROUP,
          at: this.deps.now(),
        })
        .catch((error) => log("warn", "legacy-schedule-notice", errorMessage(error)));
    }
    log("warn", "legacy-schedule-paused", legacy.map((loop) => loop.id).join(","));
    return legacy.length;
  }

  async recover(): Promise<number> {
    for (const loop of this.deps.loops.list()) {
      if (loop.state === "deleted" && !this.deps.loops.busy(loop.id)) {
        this.deps.loops.purge(loop.id);
      }
    }
    const touched = await this.deps.turns.recover();
    this.pauseLegacySchedules();
    this.deps.appendLog({ event: "boot-recovery", touched });
    this.deps.turns.requestDrain();
    return touched;
  }

  async onReady(): Promise<boolean> {
    await this.deps.restart.closeRestartSlot();
    if (!this.deps.bootNotice) return false;
    const bootId = this.deps.bootId();
    if (!bootId) {
      log("warn", "boot-notice", "no-boot-id");
      return false;
    }
    const previous = this.deps.meta.bootNotice();
    if (!shouldAnnounceBoot(previous.bootId, bootId)) return false;
    const at = this.deps.now();
    try {
      const notice = await this.deps.notices.emit({
        head: messageText("N1001", at),
        group: SYSTEM_GROUP,
        at,
      });
      this.deps.meta.setBootNotice({ bootId, at: new Date(at).toISOString(), noticeId: notice.id });
      log("info", "boot-notice", bootId, notice.id);
      return true;
    } catch (error) {
      log("error", "boot-notice", errorMessage(error));
      return false;
    }
  }
}
