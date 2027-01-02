import type { ProgressMark, ReplyTarget } from "../../shared/messaging.ts";
import type { SlackContext } from "../types.ts";
import type { SlackStatusBoard } from "../adapters/status-board.ts";

export class StartTurnStatus {
  constructor(private readonly slackStatusBoard: SlackStatusBoard) {}

  execute(ctx: ReplyTarget): Promise<ProgressMark | null> {
    return this.slackStatusBoard.start(ctx as SlackContext);
  }
}

export class FinishTurnStatus {
  constructor(private readonly slackStatusBoard: SlackStatusBoard) {}

  execute(ctx: ReplyTarget): Promise<void> {
    return this.slackStatusBoard.finish(ctx as SlackContext);
  }
}
