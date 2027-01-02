import type { ConversationService } from "../conversations/service.ts";
import type { TurnCatalog } from "./catalog.ts";
import type { TurnControl } from "./control.ts";
import type { TurnProgress } from "./progress.ts";
import { now } from "../../../../shared/clock.ts";

export class StopSession {
  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly conversations: ConversationService,
    private readonly turnControl: TurnControl,
    private readonly turnProgress: TurnProgress,
  ) {}

  async execute(input: { channel: string; thread: string; botId: string }): Promise<void> {
    const conversation = this.conversations.byThread(input.thread, input.botId);
    if (!conversation) return;
    const turns = this.turnCatalog
      .listNonFinished()
      .filter((turn) => turn.state.conversationId === conversation.id);
    for (const turn of turns) {
      if (turn.state.status === "queued") {
        turn.cancel({ error: "stopped", at: now() });
        this.turnCatalog.save(turn);
        await this.turnProgress.clear(turn.state);
      } else {
        await this.turnControl.interruptRunning(turn, "interrupted");
      }
    }
  }
}
