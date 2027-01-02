import { log } from "../../../../shared/log.ts";
import { errorMessage } from "../../../../shared/errors.ts";
import { isFinished, type Turn } from "../../../domain/turns/model.ts";
import type { TurnCatalog } from "./catalog.ts";
import type { TurnEvents } from "./events.ts";
import type { TurnProgress } from "./progress.ts";
import type { WorkerPool } from "./worker-pool.ts";
import type { ConversationService } from "../conversations/service.ts";
import { now as clockNow } from "../../../../shared/clock.ts";

export class TurnControl {
  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly conversations: ConversationService,
    private readonly workerPool: WorkerPool,
    private readonly turnProgress: TurnProgress,
    private readonly turnEvents: TurnEvents,
  ) {}

  async interruptRunning(
    turn: Turn,
    status: "interrupted" | "cancelled",
    code?: string,
  ): Promise<void> {
    const live = this.turnCatalog.byId(turn.id);
    if (!live || isFinished(live.state)) return;
    const now = clockNow();
    if (status === "cancelled") live.cancel({ error: code ?? "cancelled", at: now });
    else live.interrupt({ at: now, scheduled: false, error: code });
    if (code) live.state.errorCode = code;
    this.turnCatalog.save(live);
    if (live.state.conversationId != null)
      this.conversations.setActiveTurn(live.state.conversationId, null);
    const entry = this.workerPool.get(this.workerPool.workerKeyFor(live.state));
    if (entry) {
      try {
        await entry.worker.abort?.();
      } catch (error) {
        log("warn", "abort", errorMessage(error));
      }
      this.workerPool.drop(entry.key);
    }
    await this.turnProgress.clear(live.state);
    if (live.state.origin === "loop" && live.state.loopRoundId != null) {
      await this.turnEvents.emit("round-outcome", {
        turn: live,
        result: {
          delivered: false,
          noop: false,
          messageId: null,
          channel: null,
        },
      });
    }
  }
}
