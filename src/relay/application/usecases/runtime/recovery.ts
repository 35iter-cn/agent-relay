import { log } from "../../../../shared/log.ts";
import { errorMessage } from "../../../../shared/errors.ts";
import { messageText } from "../../../domain/notices/replies.ts";
import { SYSTEM_GROUP } from "../../../../shared/consts.ts";
import { shouldAnnounceBoot } from "../../../../shared/boot.ts";
import type { MetaStore } from "../../ports/meta.ts";
import type { NoticeService } from "../notices/service.ts";
import type { TurnEvents } from "../turns/events.ts";
import type { RecoverTurns } from "../turns/recover-turns.ts";
import type { LoopService } from "../loops/service.ts";
import type { CloseRestartSlot } from "./close-restart-slot.ts";
import { now } from "../../../../shared/clock.ts";

export class Recovery {
  constructor(
    private readonly recoverTurns: RecoverTurns,
    private readonly turnEvents: TurnEvents,
    private readonly loops: LoopService,
    private readonly closeRestartSlot: CloseRestartSlot,
    private readonly notices: NoticeService,
    private readonly metaStore: MetaStore,
    private readonly appendLog: (record: Record<string, unknown>) => void,
    private readonly bootId: () => string | null,
    private readonly bootNotice: boolean,
  ) {}

  pauseLegacySchedules(): number {
    const legacy = this.loops
      .list()
      .filter((loop) => loop.state === "armed" && !String(loop.cron ?? "").trim());
    if (!legacy.length) return 0;
    for (const loop of legacy) {
      this.loops.setState(loop.id, "paused");
      void this.notices
        .emit({
          head: messageText("N2001", now()),
          text: loop.id,
          group: SYSTEM_GROUP,
          at: now(),
        })
        .catch((error) => log("warn", "legacy-schedule-notice", errorMessage(error)));
    }
    log("warn", "legacy-schedule-paused", legacy.map((loop) => loop.id).join(","));
    return legacy.length;
  }

  async recover(): Promise<number> {
    for (const loop of this.loops.list()) {
      if (loop.state === "deleted" && !this.loops.busy(loop.id)) {
        this.loops.purge(loop.id);
      }
    }
    const touched = await this.recoverTurns.execute();
    this.pauseLegacySchedules();
    this.appendLog({ event: "boot-recovery", touched });
    this.turnEvents.requestDrain();
    return touched;
  }

  async onReady(): Promise<boolean> {
    await this.closeRestartSlot.execute();
    if (!this.bootNotice) return false;
    const bootId = this.bootId();
    if (!bootId) {
      log("warn", "boot-notice", "no-boot-id");
      return false;
    }
    const previous = this.metaStore.bootNotice();
    if (!shouldAnnounceBoot(previous.bootId, bootId)) return false;
    const at = now();
    try {
      const notice = await this.notices.emit({
        head: messageText("N1001", at),
        group: SYSTEM_GROUP,
        at,
      });
      this.metaStore.setBootNotice({
        bootId,
        at: new Date(at).toISOString(),
        noticeId: notice.id,
      });
      log("info", "boot-notice", bootId, notice.id);
      return true;
    } catch (error) {
      log("error", "boot-notice", errorMessage(error));
      return false;
    }
  }
}
