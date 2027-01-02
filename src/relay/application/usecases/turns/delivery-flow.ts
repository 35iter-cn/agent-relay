import type { Turn, TurnLoopInfo, TurnState } from "../../../domain/turns/model.ts";
import type { TurnCatalog } from "./catalog.ts";
import type { TurnEvents, RoundOutcome } from "./events.ts";
import type { TurnProgress } from "./progress.ts";
import type { DeliveryService } from "../delivery/service.ts";
import type { DeliveryTarget } from "../../../domain/delivery/model.ts";
import type { ConversationService } from "../conversations/service.ts";
import type { LoopRoundCatalog } from "../loops/catalog.ts";
import { now as clockNow } from "../../../../shared/clock.ts";

export class TurnDeliveryFlow {
  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly delivery: DeliveryService,
    private readonly conversations: ConversationService,
    private readonly turnProgress: TurnProgress,
    private readonly turnEvents: TurnEvents,
    private readonly loopRoundCatalog: LoopRoundCatalog,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  private deliveryTargetFor(turn: TurnState, loop: TurnLoopInfo | null): DeliveryTarget {
    if (turn.origin === "loop" || (turn.loopRoundId != null && !turn.channel)) {
      const roundThread = turn.thread ?? turn.replyTo;
      if (roundThread) {
        return {
          kind: "reply",
          channel: turn.channel,
          thread: roundThread,
          replyTo: roundThread,
          botId: turn.botId ?? loop?.botId ?? "pi",
          group: null,
          title: null,
        };
      }
      return {
        kind: "notice",
        channel: null,
        thread: null,
        replyTo: null,
        botId: turn.botId ?? loop?.botId ?? "pi",
        group: "loop",
        title: loop ? `${loop.title || loop.id} · round ${loop.round}` : null,
      };
    }
    if (turn.loopRoundId != null) {
      const thread = turn.thread ?? turn.replyTo;
      if (thread) {
        return {
          kind: "reply",
          channel: turn.channel,
          thread,
          replyTo: thread,
          botId: turn.botId ?? loop?.botId ?? "pi",
          group: null,
          title: null,
        };
      }
      return {
        kind: "notice",
        channel: turn.channel,
        thread: null,
        replyTo: null,
        botId: turn.botId ?? loop?.botId ?? "pi",
        group: "loop",
        title: loop ? `${loop.title || loop.id} · round ${loop.round}` : null,
      };
    }
    const thread = turn.thread ?? turn.replyTo;
    return {
      kind: "reply",
      channel: turn.channel,
      thread,
      replyTo: turn.replyTo ?? thread,
      botId: turn.botId ?? "pi",
      group: null,
      title: null,
    };
  }

  targetFor(turn: Turn): DeliveryTarget {
    return this.deliveryTargetFor(turn.state, this.loopRoundCatalog.turnInfo(turn));
  }

  private async emitRoundOutcome(turn: Turn, result: RoundOutcome): Promise<void> {
    await this.turnEvents.emit("round-outcome", { turn, result });
  }

  async deliverTurn(turn: Turn, content: string): Promise<void> {
    const loop = this.loopRoundCatalog.turnInfo(turn);
    const target = this.deliveryTargetFor(turn.state, loop);
    const delivery = this.delivery.create({
      turnId: turn.id,
      target,
      content,
    });
    await this.deliverExisting(turn, delivery.id);
  }

  async deliverExisting(turnPassed: Turn, deliveryId: string): Promise<void> {
    const delivery = this.delivery.byId(deliveryId);
    if (!delivery) return;
    const outcome = await this.delivery.deliver(deliveryId);
    const turn = this.turnCatalog.byId(turnPassed.id);
    if (!turn) return;
    const now = clockNow();
    if (!outcome.failed) {
      const quiet = Boolean(outcome.quiet);
      const deliveryAfter = this.delivery.byId(deliveryId);
      const messageId =
        deliveryAfter?.state.parts.find((part) => part.kind !== "media" && part.messageId)
          ?.messageId ??
        deliveryAfter?.state.parts.find((part) => part.messageId)?.messageId ??
        null;
      const channel =
        deliveryAfter?.state.target.channel ??
        (messageId ? null : (deliveryAfter?.state.target.channel ?? null));
      if (quiet) turn.markQuiet(now);
      else turn.settleDelivery({ at: now });
      this.turnCatalog.save(turn);
      this.appendLog({
        event: quiet ? "answer-quiet" : "done",
        turn: turn.id,
        conversation: turn.state.conversationId,
        code: turn.state.errorCode ?? null,
        elapsedMs: turn.state.elapsedMs ?? null,
      });
      if (turn.state.conversationId != null)
        this.conversations.setActiveTurn(turn.state.conversationId, null);
      await this.turnProgress.clear(turn.state);
      if (turn.state.origin === "loop") {
        await this.emitRoundOutcome(turn, {
          delivered: !quiet && Boolean(messageId),
          noop: quiet,
          messageId,
          channel,
        });
      }
      this.turnEvents.requestDrain();
      return;
    }
    const deliveryAfter = this.delivery.byId(deliveryId) ?? delivery;
    const errorText = deliveryAfter.state.error ?? "reply-failed";
    const policy = this.delivery.retryPolicy(deliveryAfter);
    const windowLeft = this.delivery.retryWindowLeft(deliveryAfter);
    if (outcome.retryable && windowLeft > 0) {
      const retryAt = now + Math.min(policy.intervalMs, windowLeft);
      deliveryAfter.scheduleRetry(retryAt, errorText, now);
      this.delivery.save(deliveryAfter);
      turn.resumeDelivery(now);
      turn.state.status = "retrying";
      turn.state.errorText = errorText;
      turn.state.retryAt = retryAt;
      turn.state.updatedAt = now;
      this.turnCatalog.save(turn);
      this.appendLog({
        event: "delivery-retry-scheduled",
        turn: turn.id,
        at: retryAt,
      });
      this.turnEvents.requestDrain();
      return;
    }
    deliveryAfter.markFailed(errorText, now);
    deliveryAfter.state.attempts += 1;
    this.delivery.save(deliveryAfter);
    turn.markFailed({ at: now, errorCode: "E4001", errorText });
    this.turnCatalog.save(turn);
    this.appendLog({ event: "delivery-failed", code: "E4001", turn: turn.id, error: errorText });
    if (turn.state.conversationId != null)
      this.conversations.setActiveTurn(turn.state.conversationId, null);
    await this.turnProgress.clear(turn.state);
    await this.delivery.announceUndelivered(deliveryAfter);
    if (turn.state.origin === "loop") {
      await this.emitRoundOutcome(turn, {
        delivered: false,
        noop: false,
        messageId: null,
        channel: null,
      });
    }
    this.turnEvents.requestDrain();
  }

  async finishWithoutDelivery(turn: Turn): Promise<void> {
    const now = clockNow();
    if (
      turn.state.status === "running" ||
      turn.state.status === "answered" ||
      turn.state.status === "retrying"
    ) {
      turn.state.updatedAt = now;
      this.turnCatalog.save(turn);
    } else if (
      turn.state.status === "failed" ||
      turn.state.status === "cancelled" ||
      turn.state.status === "interrupted"
    ) {
      turn.state.updatedAt = now;
      this.turnCatalog.save(turn);
    }
    if (turn.state.conversationId != null) {
      this.conversations.setActiveTurn(turn.state.conversationId, null);
    }
    await this.turnProgress.clear(turn.state);
    if (turn.state.origin === "loop" && turn.state.loopRoundId != null) {
      const quiet =
        turn.state.status !== "failed" &&
        turn.state.status !== "cancelled" &&
        turn.state.status !== "interrupted";
      await this.emitRoundOutcome(turn, {
        delivered: false,
        noop: quiet,
        messageId: null,
        channel: null,
      });
    }
    this.appendLog({
      event: "turn-finished",
      turn: turn.id,
      status: turn.state.status,
      code: turn.state.errorCode ?? null,
    });
    this.turnEvents.requestDrain();
  }

  async retryDueDeliveries(nowMs: number): Promise<void> {
    for (const turn of this.turnCatalog.retryingDue(nowMs)) {
      const delivery = this.delivery.byTurn(turn.id);
      if (!delivery) continue;
      const live = this.turnCatalog.byId(turn.id);
      if (!live) continue;
      live.resumeDelivery(nowMs);
      this.turnCatalog.save(live);
      await this.deliverExisting(live, delivery.id);
    }
  }
}
