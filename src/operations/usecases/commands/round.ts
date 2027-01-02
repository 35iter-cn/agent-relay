import type { LoopRoundCatalog } from "../../../loops/catalog.ts";
import type { RoundRecord } from "../../../loops/model.ts";
import type { CommandInput, CommandResult, CommandUseCase } from "../../model/command.ts";

function roundRows(rounds: RoundRecord[]) {
  return rounds.map((round) => ({
    id: round.id,
    loopId: round.loopId,
    round: round.round,
    turn: round.turnId,
    status: round.status,
    outcome: round.outcome,
    trigger: round.trigger,
    startedAt: new Date(round.startedAt).toISOString(),
    finishedAt: round.finishedAt == null ? null : new Date(round.finishedAt).toISOString(),
    channel: round.channel,
    thread: round.threadTs,
    messageId: round.messageId,
    error: round.error,
  }));
}

export class ListLoopRounds implements CommandUseCase {
  readonly ops = ["loop-rounds"];

  constructor(private readonly loopRoundCatalog: LoopRoundCatalog) {}

  execute(command: CommandInput): CommandResult {
    const id = String(command.id ?? "");
    const rounds = roundRows(this.loopRoundCatalog.rounds(id, Number(command.limit ?? 20)));
    return { ok: true, rounds };
  }
}

export class ListRounds implements CommandUseCase {
  readonly ops = ["round-list"];

  constructor(private readonly loopRoundCatalog: LoopRoundCatalog) {}

  execute(command: CommandInput): CommandResult {
    const id = String(command.id ?? "");
    const rawRounds = id
      ? this.loopRoundCatalog.rounds(id, Number(command.limit ?? 50))
      : this.loopRoundCatalog.allRounds();
    return { ok: true, rounds: roundRows(rawRounds) };
  }
}
