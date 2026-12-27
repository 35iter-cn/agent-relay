import type { AddressRepository } from "../../application/contracts/persistence.ts";
import type { RowAddress } from "../../application/contracts/types.ts";
import type { SqliteDb } from "../../storage.ts";
import { addressKey, addressOfJob } from "./address.ts";
import { addressBusy, conversationIdForKey, parseRoundKey, roundFor } from "./queries.ts";

export function createAddressRepository(db: SqliteDb): AddressRepository {
  return {
    slotFor(key: string, job: object | null = null): string {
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
    },
    addressOfJob(job: object | null | undefined): RowAddress | null {
      return addressOfJob(job);
    },
    jobAddress(job: object | null | undefined, key: string | null | undefined): RowAddress | null {
      const direct = addressOfJob(job);
      if (direct) return direct;
      if (!job && !key) return null;
      const conversationId = conversationIdForKey(db, key);
      let loopRoundId: number | null = null;
      if (conversationId == null) {
        const parsed = parseRoundKey(key);
        loopRoundId = parsed ? (roundFor(db, parsed.loopId, parsed.round)?.id ?? null) : null;
      }
      return addressOfJob({ conversationId, targetRoundId: loopRoundId });
    },
    addressBusy(address: RowAddress | null | undefined, options = {}): boolean {
      return addressBusy(db, address, options);
    },
    roundIdFor(loopId: string, round?: number): number | null {
      return roundFor(db, loopId, round)?.id ?? null;
    },
  };
}
