import type {
  Delivery,
  DeliveryPart,
  DeliveryState,
  DeliveryTarget,
} from "../../domain/delivery/model.ts";

export interface DeliveryRepository {
  byId(id: string): Delivery | null;
  byTurn(turnId: string): Delivery | null;
  create(input: {
    id: string;
    turnId: string;
    target: DeliveryTarget;
    content: string;
    state?: DeliveryState;
    now: number;
  }): Delivery;
  save(delivery: Delivery): void;
  savePart(deliveryId: string, part: DeliveryPart): void;
  due(nowMs: number): Delivery[];
  list(): Delivery[];
}
