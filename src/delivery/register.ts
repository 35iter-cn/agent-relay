import { asClass, type AwilixContainer } from "awilix";
import { DeliveryStore } from "./store.ts";
import { DeliveryService } from "./service.ts";

export function registerDelivery(container: AwilixContainer): void {
  container.register({
    deliveryStore: asClass(DeliveryStore).singleton(),
    delivery: asClass(DeliveryService).singleton(),
  });
}
