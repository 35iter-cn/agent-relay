import type { ApplicationServices } from "../contracts/services.ts";
import type {
  IdleTimerMap,
  MapOps,
  PoolByKey,
  PoolRegistry,
  SessionDeliveryMap,
  SyntheticBufferMap,
  WorkerRegistry,
} from "../contracts/runtime.ts";

export function createSessionRegistry(db: unknown, services: ApplicationServices) {
  const workers: WorkerRegistry = new Map();
  const pools: PoolRegistry = new Map();
  const poolByKey: PoolByKey = new Map();
  const idleTimers: IdleTimerMap = new Map();
  const sessionDelivery: SessionDeliveryMap = new Map();
  const syntheticBuffers: SyntheticBufferMap = new Map();

  function slotFor(key: unknown, job: unknown = null): unknown {
    if (!db) return key;
    let address = services.addressOfJob(job);
    if (!address && key) {
      const conversationId = services.conversationIdForKey(db, key);
      if (conversationId != null) address = { conversationId: Number(conversationId) };
      else {
        const parsed = services.parseRoundKey(key);
        const round = parsed ? services.roundFor(db, parsed.loopId, parsed.round) : null;
        if (round?.id != null) address = { loopRoundId: Number(round.id) };
      }
    }
    return services.addressKey(address) ?? key;
  }

  function mapGet<T>(map: Map<unknown, T>, key: unknown, job: unknown = null): T | undefined {
    const slot = slotFor(key, job);
    if (map.has(slot)) return map.get(slot);
    if (slot !== key && map.has(key)) return map.get(key);
    return undefined;
  }

  function mapHas<T>(map: Map<unknown, T>, key: unknown, job: unknown = null): boolean {
    const slot = slotFor(key, job);
    return map.has(slot) || (slot !== key && map.has(key));
  }

  function mapSet<T>(map: Map<unknown, T>, key: unknown, value: T, job: unknown = null): unknown {
    const slot = slotFor(key, job);
    map.set(slot, value);
    if (slot !== key) map.delete(key);
    return slot;
  }

  function mapDelete<T>(map: Map<unknown, T>, key: unknown, job: unknown = null): void {
    const slot = slotFor(key, job);
    map.delete(slot);
    if (slot !== key) map.delete(key);
  }

  const ops: MapOps = { mapGet, mapHas, mapSet, mapDelete, slotFor };
  return { workers, pools, poolByKey, idleTimers, sessionDelivery, syntheticBuffers, ...ops };
}
