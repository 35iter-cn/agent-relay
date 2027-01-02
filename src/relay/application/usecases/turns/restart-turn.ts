import { isFinished } from "../../../domain/turns/model.ts";
import type { Prompts } from "./prompts.ts";
import type { TurnCatalog } from "./catalog.ts";
import type { TurnControl } from "./control.ts";
import type { TurnEvents } from "./events.ts";
import { now } from "../../../../shared/clock.ts";

export class RestartTurn {
  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly turnControl: TurnControl,
    private readonly prompts: Prompts,
    private readonly turnEvents: TurnEvents,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  async execute(input: { turn?: string | null; text?: string }): Promise<{
    rejected?: string;
    turn?: string;
    outcome?: string;
    next?: string;
  }> {
    const turn = this.turnCatalog.byId(String(input.turn ?? ""));
    if (!turn) return { rejected: "unknown" };
    if (isFinished(turn.state) && !turn.state.loopParkedAt)
      return { rejected: "not-running", turn: turn.id };
    if (!isFinished(turn.state)) {
      const scheduledLike = turn.state.origin === "schedule" || turn.state.origin === "wake";
      await this.turnControl.interruptRunning(turn, scheduledLike ? "cancelled" : "interrupted");
    }
    const base = this.turnCatalog.byId(turn.id) ?? turn;
    const text = [String(input.text ?? "").trim(), this.prompts.restartPrompt()]
      .filter(Boolean)
      .join("\n\n");
    const next = this.turnCatalog.create({
      origin: "stall_restart",
      conversationId: base.state.conversationId,
      loopId: base.state.loopId,
      loopRoundId: base.state.loopRoundId,
      promptText: text || base.state.promptText,
      botId: base.state.botId,
      channel: base.state.channel,
      thread: base.state.thread,
      replyTo: base.state.replyTo,
      rootText: base.state.rootText,
      dedupeId: `stall-restart-${now()}`,
      auto: "stall-restart",
      authorId: base.state.authorId,
      authorType: base.state.authorType,
      authorUsername: base.state.authorUsername,
      attachments: base.state.attachments,
      status: "queued",
    });
    base.state.retriedBy = next.id;
    this.turnCatalog.save(base);
    this.appendLog({ event: "restart", turn: next.id, from: base.id });
    this.turnEvents.requestDrain();
    return { turn: turn.id, outcome: "restarted", next: next.id };
  }
}
