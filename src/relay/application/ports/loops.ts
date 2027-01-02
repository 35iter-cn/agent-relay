import type { LoopRecord, RoundRecord } from "../../domain/loops/model.ts";

export interface LoopRepository {
  list(): LoopRecord[];
  get(id: string): LoopRecord | null;
  insert(loop: LoopRecord): void;
  save(loop: LoopRecord): void;
  delete(id: string): void;
  roundById(id: number): RoundRecord | null;
  roundByLoopRound(loopId: string, round: number): RoundRecord | null;
  roundByTurn(turnId: string): RoundRecord | null;
  rounds(loopId: string, limit?: number): RoundRecord[];
  listRounds(): RoundRecord[];
  insertRound(round: Omit<RoundRecord, "id">): RoundRecord;
  saveRound(round: RoundRecord): void;
  countRoundsSince(sinceMs: number): number;
  purgeLoopRounds(loopId: string): void;
}
