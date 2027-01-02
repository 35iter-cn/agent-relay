import type { ReplyTarget } from "../shared/messaging.ts";
import type { StartTurnStatus } from "../slack/usecases/turn-status.ts";
import type { FinishTurnStatus } from "../slack/usecases/turn-status.ts";
import type { Turn, TurnState } from "./model.ts";

export class TurnProgress {
  constructor(
    private readonly startTurnStatus: StartTurnStatus,
    private readonly finishTurnStatus: FinishTurnStatus,
  ) {}

  context(turn: TurnState): ReplyTarget {
    return {
      turnId: turn.id,
      channel: turn.channel,
      thread: turn.thread ?? turn.replyTo,
      replyTo: turn.replyTo ?? turn.thread,
      botId: turn.botId,
    };
  }

  async start(turn: Turn | TurnState): Promise<void> {
    const state = "state" in turn ? turn.state : turn;
    try {
      await this.startTurnStatus.execute(this.context(state));
    } catch {
      // progress is best-effort; the turn proceeds either way
    }
  }

  async clear(turn: TurnState): Promise<void> {
    try {
      await this.finishTurnStatus.execute(this.context(turn));
    } catch {
      // progress is best-effort
    }
  }
}
