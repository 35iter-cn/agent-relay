import type { TurnCatalog } from "../turns/catalog.ts";
import type { LoopRepository } from "../../ports/loops.ts";

export class DeleteLoop {
  constructor(
    private readonly loopStore: LoopRepository,
    private readonly turnCatalog: TurnCatalog,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  execute(id: string): { refused?: string; id?: string; deleted?: boolean } {
    const loop = this.loopStore.get(id);
    if (!loop) return { refused: "not-found" };
    if (this.turnCatalog.activeForLoop(id)) return { refused: "busy" };
    this.loopStore.purgeLoopRounds(id);
    this.loopStore.delete(id);
    this.appendLog({ event: "loop-deleted", loop: id });
    return { id, deleted: true };
  }
}
