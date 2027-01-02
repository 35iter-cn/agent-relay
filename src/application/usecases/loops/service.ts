import type { Turn, TurnLoopInfo } from "../../../domain/turns/model.ts";
import type { TurnCatalog } from "../turns/catalog.ts";
import type { LoopRoundCatalog } from "./catalog.ts";
import type { CreateLoop } from "./create-loop.ts";
import type { DeleteLoop } from "./delete-loop.ts";
import type { RoundOutcome } from "../turns/events.ts";
import type { RunLoopRound } from "./run-loop-round.ts";
import type { SetLoopState } from "./set-loop-state.ts";
import type { SettleRound } from "./settle-round.ts";
import type { StartDueLoops } from "./start-due-loops.ts";
import type { UpdateLoop } from "./update-loop.ts";
import type { LoopRecord, RoundRecord } from "../../../domain/loops/model.ts";

export interface LoopTurns {
  create(request: Parameters<TurnCatalog["create"]>[0]): Turn;
  activeForLoop(loopId: string): Turn | null;
  activeForRound(roundId: number): Turn | null;
  latestForRound(roundId: number): Turn | null;
  save?(turn: Turn): void;
}

export class LoopService {
  constructor(
    private readonly loopRoundCatalog: LoopRoundCatalog,
    private readonly createLoop: CreateLoop,
    private readonly updateLoop: UpdateLoop,
    private readonly setLoopState: SetLoopState,
    private readonly deleteLoop: DeleteLoop,
    private readonly runLoopRound: RunLoopRound,
    private readonly startDueLoops: StartDueLoops,
    private readonly settleRoundUsecase: SettleRound,
    private readonly turnCatalog: TurnCatalog,
  ) {}

  list(): LoopRecord[] {
    return this.loopRoundCatalog.list();
  }

  get(id: string): LoopRecord | null {
    return this.loopRoundCatalog.get(id);
  }

  round(id: number): RoundRecord | null {
    return this.loopRoundCatalog.round(id);
  }

  rounds(loopId: string, limit?: number): RoundRecord[] {
    return this.loopRoundCatalog.rounds(loopId, limit);
  }

  allRounds(): RoundRecord[] {
    return this.loopRoundCatalog.allRounds();
  }

  roundByTurn(turnId: string): RoundRecord | null {
    return this.loopRoundCatalog.roundByTurn(turnId);
  }

  turnInfo(turn: Turn): TurnLoopInfo | null {
    return this.loopRoundCatalog.turnInfo(turn);
  }

  roundTarget(id: number) {
    return this.loopRoundCatalog.roundTarget(id);
  }

  create(input: Parameters<CreateLoop["execute"]>[0]) {
    return this.createLoop.execute(input);
  }

  setState(id: string, state: string) {
    return this.setLoopState.execute(id, state);
  }

  update(input: Parameters<UpdateLoop["execute"]>[0]) {
    return this.updateLoop.execute(input);
  }

  busy(loopId: string): boolean {
    return Boolean(this.turnCatalog.activeForLoop(loopId));
  }

  purge(id: string) {
    return this.deleteLoop.execute(id);
  }

  runRound(loop: LoopRecord, options?: { trigger?: string }) {
    return this.runLoopRound.execute(loop, options);
  }

  async startDue(nowMs?: number): Promise<number> {
    return this.startDueLoops.execute(nowMs);
  }

  async settleRound(turn: Turn, result: RoundOutcome): Promise<void> {
    return this.settleRoundUsecase.execute(turn, result);
  }
}
