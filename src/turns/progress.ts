import type { ChatPlatform, ReplyTarget } from "../shared/messaging.ts";
import type { Turn, TurnState } from "./model.ts";

export class TurnProgress {
  constructor(private readonly platform: ChatPlatform) {}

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
      await this.platform.onProgress(this.context(state));
    } catch {
      // progress is best-effort; the turn proceeds either way
    }
  }

  async clear(turn: TurnState): Promise<void> {
    try {
      await this.platform.onProgressDone(this.context(turn));
    } catch {
      // progress is best-effort
    }
  }
}
