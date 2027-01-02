import { Loop, type LoopState } from "../../../domain/loops/model.ts";
import type { LoopRepository } from "../../ports/loops.ts";

export class SetLoopState {
  constructor(private readonly loopStore: LoopRepository) {}

  execute(id: string, state: string): { refused?: string; id?: string; state?: string } {
    const loop = this.loopStore.get(id);
    if (!loop) return { refused: "not-found" };
    if (!["armed", "paused"].includes(state)) return { refused: "bad-state" };
    new Loop(loop).setState(state as LoopState);
    this.loopStore.save(loop);
    return { id: loop.id, state: loop.state };
  }
}
