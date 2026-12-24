import { addressKey, addressOfJob } from "../../adapters/persistence/address.ts";
import { conversationIdForKey, parseRoundKey, roundFor } from "../../adapters/persistence/queries.ts";
export function createSessionRegistry(db: any) {
  const workers = new Map();
  const pools = new Map();
  const poolByKey = new Map();
  const idleTimers = new Map();
  const sessionDelivery = new Map();
  const syntheticBuffers = new Map();

  function slotFor(key: any, job: any = null) {
    if (!db) return key;
    let address = addressOfJob(job);
    if (!address && key) {
      const conversationId = conversationIdForKey(db, key);
      if (conversationId != null) address = { conversationId: Number(conversationId) };
      else {
        const parsed = parseRoundKey(key);
        const round = parsed ? roundFor(db, parsed.loopId, parsed.round) : null;
        if (round?.id != null) address = { loopRoundId: Number(round.id) };
      }
    }
    return addressKey(address) ?? key;
  }

  function mapGet(map: any, key: any, job: any = null) {
    const slot = slotFor(key, job);
    if (map.has(slot)) return map.get(slot);
    if (slot !== key && map.has(key)) return map.get(key);
    return undefined;
  }

  function mapHas(map: any, key: any, job: any = null) {
    const slot = slotFor(key, job);
    return map.has(slot) || (slot !== key && map.has(key));
  }

  function mapSet(map: any, key: any, value: any, job: any = null) {
    const slot = slotFor(key, job);
    map.set(slot, value);
    if (slot !== key) map.delete(key);
    return slot;
  }

  function mapDelete(map: any, key: any, job: any = null) {
    const slot = slotFor(key, job);
    map.delete(slot);
    if (slot !== key) map.delete(key);
  }

  return { workers, pools, poolByKey, idleTimers, sessionDelivery, syntheticBuffers, slotFor, mapGet, mapHas, mapSet, mapDelete };
}
