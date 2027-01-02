import { isFinished } from "../../../domain/turns/model.ts";
import type { TurnCatalog } from "./catalog.ts";
import type { TurnControl } from "./control.ts";
import type { TurnProgress } from "./progress.ts";
import { now } from "../../../../shared/clock.ts";

export class CancelTurn {
  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly turnControl: TurnControl,
    private readonly turnProgress: TurnProgress,
  ) {}

  async execute(input: { turn?: string | null }): Promise<{
    rejected?: string;
    turn?: string;
    outcome?: string;
  }> {
    const id = String(input.turn ?? "");
    const turn = this.turnCatalog.byId(id);
    if (!turn) return { rejected: "unknown" };
    if (isFinished(turn.state)) return { rejected: "nothing-to-cancel", turn: turn.id };
    if (turn.state.status === "queued") {
      turn.cancel({ error: "cancelled", at: now() });
      this.turnCatalog.save(turn);
      await this.turnProgress.clear(turn.state);
      return { turn: turn.id, outcome: "cancelled" };
    }
    const scheduledLike = turn.state.origin === "schedule" || turn.state.origin === "wake";
    await this.turnControl.interruptRunning(turn, scheduledLike ? "cancelled" : "interrupted");
    return { turn: turn.id, outcome: "cancelled" };
  }
}
