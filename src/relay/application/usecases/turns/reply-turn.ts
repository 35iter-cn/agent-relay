import type { DeliveryService } from "../delivery/service.ts";
import type { TurnCatalog } from "./catalog.ts";
import type { TurnDeliveryFlow } from "./delivery-flow.ts";
import type { Turn } from "../../../domain/turns/model.ts";

export class ReplyTurn {
  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly delivery: DeliveryService,
    private readonly turnDeliveryFlow: TurnDeliveryFlow,
  ) {}

  async replyNow(turnId: string, text: string): Promise<string | null> {
    const turn = this.turnCatalog.byId(turnId);
    if (!turn) return null;
    const delivery = this.delivery.byTurn(turn.id);
    if (!delivery) {
      const target = this.turnDeliveryFlow.targetFor(turn);
      const created = this.delivery.create({ turnId: turn.id, target, content: text });
      return this.delivery.replyNow(created, text);
    }
    return this.delivery.replyNow(delivery, text);
  }

  async replyToTurn(turn: Turn | null, text: string): Promise<boolean> {
    if (!turn) return false;
    const delivered = await this.replyNow(turn.id, text);
    return Boolean(delivered);
  }
}
