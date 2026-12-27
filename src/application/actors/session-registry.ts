import type { AddressRepository } from "../contracts/persistence.ts";
import type { MapOps } from "../../domain/shared/maps.ts";
import type {
  IdleTimerMap,
  SessionDeliveryMap,
  SyntheticBufferMap,
  WorkerRegistry,
} from "../contracts/runtime.ts";

export class SessionRegistry implements MapOps {
  readonly workers: WorkerRegistry = new Map();
  readonly idleTimers: IdleTimerMap = new Map();
  readonly sessionDelivery: SessionDeliveryMap = new Map();
  readonly syntheticBuffers: SyntheticBufferMap = new Map();

  constructor(private readonly addresses: AddressRepository) {}

  slotFor(key: string, job: object | null = null): string {
    return this.addresses.slotFor(key, job);
  }

  mapGet<T>(map: Map<unknown, T>, key: string, job: object | null = null): T | undefined {
    const slot = this.slotFor(key, job);
    if (map.has(slot)) return map.get(slot);
    if (slot !== key && map.has(key)) return map.get(key);
    return undefined;
  }

  mapHas<T>(map: Map<unknown, T>, key: string, job: object | null = null): boolean {
    const slot = this.slotFor(key, job);
    return map.has(slot) || (slot !== key && map.has(key));
  }

  mapSet<T>(map: Map<unknown, T>, key: string, value: T, job: object | null = null): string {
    const slot = this.slotFor(key, job);
    map.set(slot, value);
    if (slot !== key) map.delete(key);
    return slot;
  }

  mapDelete<T>(map: Map<unknown, T>, key: string, job: object | null = null): void {
    const slot = this.slotFor(key, job);
    map.delete(slot);
    if (slot !== key) map.delete(key);
  }
}
