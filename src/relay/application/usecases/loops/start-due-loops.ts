import { log } from "../../../../shared/log.ts";
import { errorMessage } from "../../../../shared/errors.ts";
import { messageText } from "../../../domain/notices/replies.ts";
import { SYSTEM_GROUP } from "../../../../shared/consts.ts";
import type { NoticeService } from "../notices/service.ts";
import type { MetaStore } from "../../ports/meta.ts";
import type { TurnCatalog } from "../turns/catalog.ts";
import type { SlackWorkspace } from "../../ports/slack.ts";
import { LOOP_ROUNDS_PER_HOUR, Loop, roundSkipReason } from "../../../domain/loops/model.ts";
import type { RunLoopRound } from "./run-loop-round.ts";
import type { LoopRepository } from "../../ports/loops.ts";
import { now as clockNow } from "../../../../shared/clock.ts";

export class StartDueLoops {
  constructor(
    private readonly loopStore: LoopRepository,
    private readonly turnCatalog: TurnCatalog,
    private readonly notices: NoticeService,
    private readonly metaStore: MetaStore,
    private readonly runLoopRound: RunLoopRound,
    private readonly slackWorkspace: SlackWorkspace,
    private readonly appendLog: (record: Record<string, unknown>) => void,
    private readonly loopThrottleMs: number,
  ) {}

  private async throttleNotice(loopId: string): Promise<void> {
    const now = clockNow();
    const last = this.metaStore.get("loop_throttle_at");
    const lastAt = last == null ? null : Date.parse(last);
    if (lastAt != null && Number.isFinite(lastAt) && now - lastAt < this.loopThrottleMs) return;
    this.metaStore.set("loop_throttle_at", new Date(now).toISOString());
    try {
      await this.notices.emit({
        head: messageText("N2002", now),
        text: loopId,
        group: SYSTEM_GROUP,
        at: now,
      });
    } catch (error) {
      log("warn", "loop-throttle-notice", errorMessage(error));
    }
  }

  async execute(nowMs: number = clockNow()): Promise<number> {
    let started = 0;
    const maxWorkers = this.slackWorkspace.maxWorkers;
    const running = this.turnCatalog.runningCount();
    for (const loop of this.loopStore.list()) {
      const openTurn = this.turnCatalog.activeForLoop(loop.id);
      const reason = roundSkipReason({
        loop,
        nowMs,
        openTurn: Boolean(openTurn),
        running,
        maxWorkers,
        roundsLastHour: this.loopStore.countRoundsSince(nowMs - 3_600_000) + started,
        hourLimit: LOOP_ROUNDS_PER_HOUR,
      });
      if (reason === "throttled") {
        await this.throttleNotice(loop.id);
        continue;
      }
      if (reason === "busy") {
        new Loop(loop).markSkipped(nowMs);
        this.loopStore.save(loop);
        this.appendLog({ event: "loop-skip", loop: loop.id });
        continue;
      }
      if (reason) continue;
      this.runLoopRound.execute(loop, { trigger: "tick" });
      started += 1;
    }
    return started;
  }
}
