import { INTERACTION_REQUEST } from "../../../domain/turns/worker-kind.ts";
import type { InteractionRecord } from "../../ports/workers.ts";
import type { TurnCatalog } from "./catalog.ts";
import type { TurnDeliveryFlow } from "./delivery-flow.ts";
import type { TurnProgress } from "./progress.ts";
import type { WorkerEntry } from "./worker-pool.ts";
import type { ConversationService } from "../conversations/service.ts";
import type { LoopRoundCatalog } from "../loops/catalog.ts";
import { now as clockNow } from "../../../../shared/clock.ts";

export class TurnOrphanFlow {
  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly conversations: ConversationService,
    private readonly turnProgress: TurnProgress,
    private readonly turnDeliveryFlow: TurnDeliveryFlow,
    private readonly loopRoundCatalog: LoopRoundCatalog,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  onOrphanEvent(entry: WorkerEntry, record: InteractionRecord): void {
    if (record.type === INTERACTION_REQUEST) {
      this.appendLog({
        event: "ask-declined",
        turn: null,
        method: record.method ?? null,
        toolCallId: record.toolCallId ?? null,
        outcome: record.declinedWith ?? null,
      });
      return;
    }
    if (record.type === "turn_start") {
      if (!entry.orphanTurnId) this.openOrphanTurn(entry);
      return;
    }
    if (record.type === "turn_settled") {
      if (!entry.orphanTurnId) this.openOrphanTurn(entry);
      entry.orphanText = String(record.text ?? "");
      void this.finishOrphanTurn(entry);
    }
  }

  private openOrphanTurn(entry: WorkerEntry) {
    const now = clockNow();
    if (entry.conversationId != null) {
      if (this.turnCatalog.activeForConversation(entry.conversationId)) return null;
      const conversation = this.conversations.byId(entry.conversationId);
      if (!conversation) return null;
      const turn = this.turnCatalog.create({
        origin: "auto_wake",
        conversationId: entry.conversationId,
        promptText: "",
        botId: conversation.botId,
        channel: conversation.state.channel,
        thread: conversation.state.threadTs,
        replyTo: conversation.state.rootMessageId ?? conversation.state.threadTs,
        rootText: conversation.state.rootText ?? "",
        status: "running",
        auto: "auto-wake",
      });
      turn.markRunningStart(now, now);
      this.turnCatalog.save(turn);
      entry.orphanTurnId = turn.id;
      entry.orphanText = "";
      this.conversations.setActiveTurn(entry.conversationId, turn.id);
      void this.turnProgress.start(turn);
      this.appendLog({
        event: "synthetic-open",
        turn: turn.id,
        conversation: entry.conversationId,
      });
      return turn;
    }
    if (entry.loopRoundId != null) {
      if (this.turnCatalog.activeForRound(entry.loopRoundId)) return null;
      const round = this.loopRoundCatalog.roundTarget(entry.loopRoundId);
      if (!round) return null;
      const thread = round.threadTs ?? round.messageId ?? round.rootMessageId;
      const turn = this.turnCatalog.create({
        origin: "auto_wake",
        loopId: round.loopId,
        loopRoundId: round.id,
        promptText: "",
        botId: round.botId,
        channel: round.channel,
        thread,
        replyTo: thread,
        rootText: "",
        status: "running",
        auto: "auto-wake",
      });
      turn.markRunningStart(now, now);
      this.turnCatalog.save(turn);
      entry.orphanTurnId = turn.id;
      entry.orphanText = "";
      void this.turnProgress.start(turn);
      this.appendLog({ event: "synthetic-open", turn: turn.id, round: round.id });
      return turn;
    }
    return null;
  }

  private async finishOrphanTurn(entry: WorkerEntry): Promise<void> {
    const turnId = entry.orphanTurnId;
    if (!turnId) return;
    entry.orphanTurnId = null;
    const turn = this.turnCatalog.byId(turnId);
    if (!turn) return;
    const text = entry.orphanText.trim();
    const now = clockNow();
    if (!text) {
      turn.markQuiet(now);
      this.turnCatalog.save(turn);
      if (turn.state.conversationId != null)
        this.conversations.setActiveTurn(turn.state.conversationId, null);
      await this.turnProgress.clear(turn.state);
      this.appendLog({ event: "answer-quiet", turn: turn.id });
      return;
    }
    turn.markAnswered(now, text, null);
    this.turnCatalog.save(turn);
    await this.turnDeliveryFlow.deliverTurn(turn, text);
  }
}
