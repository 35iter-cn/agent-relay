import type { ApplicationServices } from "../contracts/services.ts";

export function createSessionRegistry(db: unknown, services: ApplicationServices) {
  const workers = new Map();
  const pools = new Map();
  const poolByKey = new Map();
  const idleTimers = new Map();
  const sessionDelivery = new Map();
  const syntheticBuffers = new Map();

  function slotFor(key: any, job: any = null) {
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

  function mapGet(map: Map<any, any>, key: any, job: any = null) {
    const slot = slotFor(key, job);
    if (map.has(slot)) return map.get(slot);
    if (slot !== key && map.has(key)) return map.get(key);
    return undefined;
  }

  function mapHas(map: Map<any, any>, key: any, job: any = null) {
    const slot = slotFor(key, job);
    return map.has(slot) || (slot !== key && map.has(key));
  }

  function mapSet(map: Map<any, any>, key: any, value: any, job: any = null) {
    const slot = slotFor(key, job);
    map.set(slot, value);
    if (slot !== key) map.delete(key);
    return slot;
  }

  function mapDelete(map: Map<any, any>, key: any, job: any = null) {
    const slot = slotFor(key, job);
    map.delete(slot);
    if (slot !== key) map.delete(key);
  }

  return { workers, pools, poolByKey, idleTimers, sessionDelivery, syntheticBuffers, slotFor, mapGet, mapHas, mapSet, mapDelete };
}
