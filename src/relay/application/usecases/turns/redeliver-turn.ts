import type { DeliveryService } from "../delivery/service.ts";
import type { TurnCatalog } from "./catalog.ts";
import type { TurnDeliveryFlow } from "./delivery-flow.ts";
import { now } from "../../../../shared/clock.ts";

export class RedeliverTurn {
  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly delivery: DeliveryService,
    private readonly turnDeliveryFlow: TurnDeliveryFlow,
  ) {}

  async execute(input: { turn?: string | null; conversation?: number | null }): Promise<{
    rejected?: string;
    turn?: string;
    outcome?: string;
  }> {
    let turn = input.turn ? this.turnCatalog.byId(String(input.turn)) : null;
    if (!turn && input.conversation != null) {
      turn = this.turnCatalog.latestForConversation(Number(input.conversation));
    }
    if (!turn) return { rejected: "nothing-to-redeliver" };
    const delivery = this.delivery.byTurn(turn.id);
    if (!delivery || !delivery.state.content)
      return { rejected: "nothing-to-redeliver", turn: turn.id };
    delivery.state.state = "pending";
    delivery.state.retryAt = null;
    delivery.state.error = null;
    delivery.state.failedAt = null;
    delivery.state.attempts = 0;
    delivery.state.updatedAt = now();
    this.delivery.save(delivery);
    turn.redeliver(now());
    this.turnCatalog.save(turn);
    await this.turnDeliveryFlow.deliverExisting(turn, delivery.id);
    const after = this.turnCatalog.byId(turn.id) ?? turn;
    if (after.state.status === "failed") return { rejected: "delivery-failed", turn: after.id };
    return {
      turn: after.id,
      outcome: after.state.status === "done" ? "delivered" : after.state.status,
    };
  }
}
