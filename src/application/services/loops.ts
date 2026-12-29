import { Loop } from "../../domain/loops/entity.ts";
import type { LoopState } from "../../domain/loops/types.ts";
import type { LoopRecord, LoopStore, MetaStore } from "../contracts/runtime.ts";
import type { LoopRepositoryPort } from "../contracts/persistence.ts";

export interface LoopServiceDeps {
  loops: LoopStore;
  loopsRepo: LoopRepositoryPort;
  meta: MetaStore;
}

export class LoopService {
  constructor(private readonly deps: LoopServiceDeps) {}

  ensure(loop: LoopRecord, at: number): void {
    this.deps.loopsRepo.ensure(loop, at);
  }

  rememberRound(input: {
    loopId: string;
    round: number;
    jobId: string;
    sessionId?: string | null;
    startedAt?: number;
    trigger?: string | null;
    lateMs?: number | null;
  }): number {
    return this.deps.loopsRepo.rememberRound(input);
  }

  touch(input: { loopId: string; round: number; runId: string; at: number }): void {
    this.deps.loopsRepo.touch(input);
    this.deps.meta.addRoundStamp(Number(input.at));
  }

  setState(loop: LoopRecord, state: LoopState): LoopRecord {
    new Loop(loop).setState(state);
    this.save(loop);
    return loop;
  }

  save(loop: LoopRecord): LoopRecord {
    this.deps.loops.save(loop);
    return loop;
  }
}
