import { log } from "../../../../shared/log.ts";
import { errorMessage } from "../../../../shared/errors.ts";
import { messageText } from "../../../domain/notices/replies.ts";
import { SYSTEM_GROUP } from "../../../../shared/consts.ts";
import type { NoticeService } from "../notices/service.ts";
import type { Turn } from "../../../domain/turns/model.ts";
import type { RoundOutcome, TurnEvents } from "../turns/events.ts";
import { Loop, truncateOutput } from "../../../domain/loops/model.ts";
import type { LoopRepository } from "../../ports/loops.ts";
import { now as clockNow } from "../../../../shared/clock.ts";

export class SettleRound {
  constructor(
    private readonly loopStore: LoopRepository,
    private readonly turnEvents: TurnEvents,
    private readonly notices: NoticeService,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {
    this.turnEvents.on("round-outcome", ({ turn, result }) => this.execute(turn, result));
  }

  async execute(turn: Turn, result: RoundOutcome): Promise<void> {
    const round =
      turn.state.loopRoundId != null
        ? this.loopStore.roundById(turn.state.loopRoundId)
        : this.loopStore.roundByTurn(turn.id);
    if (!round) return;
    const loop = this.loopStore.get(round.loopId);
    const now = clockNow();
    let outcome: string;
    let countStreak = true;
    if (turn.state.status === "cancelled" || turn.state.status === "interrupted") {
      outcome = "cancelled";
      countStreak = false;
    } else if (turn.state.status === "failed" && !result.delivered) {
      outcome = turn.state.errorCode ? "failed" : result.noop ? "noop" : "failed";
    } else if (result.noop || turn.state.noop) {
      outcome = "noop";
    } else if (result.delivered && result.messageId) {
      outcome = "ok";
    } else {
      outcome = "failed";
      if (!turn.state.errorText) {
        turn.state.errorText = result.delivered ? "no-message-id" : "reply-failed";
        turn.state.updatedAt = now;
      }
    }
    round.status = turn.state.status;
    round.outcome = outcome;
    round.error = turn.state.errorText;
    round.finishedAt = now;
    round.channel = result.channel ?? round.channel;
    round.threadTs = round.threadTs ?? result.messageId;
    round.messageId = result.messageId ?? round.messageId;
    if (result.messageId && !round.rootMessageId) round.rootMessageId = result.messageId;
    this.loopStore.saveRound(round);
    if (loop) {
      new Loop(loop).recordOutcome(outcome, result.messageId, countStreak);
      if (countStreak && loop.failStreak >= 3 && loop.state === "armed") {
        new Loop(loop).pause();
        try {
          await this.notices.emit({
            head: messageText("N2001", now),
            text: loop.id,
            group: SYSTEM_GROUP,
            at: now,
          });
        } catch (error) {
          log("warn", "loop-pause-notice", errorMessage(error));
        }
      }
      this.loopStore.save(loop);
    }
    this.appendLog({
      event: "loop-round-finished",
      loop: round.loopId,
      round: round.round,
      turn: turn.id,
      outcome,
      output: truncateOutput(turn.state.resultText ?? "").length,
    });
  }
}
