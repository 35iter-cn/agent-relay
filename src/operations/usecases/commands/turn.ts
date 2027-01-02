import type { CancelTurn } from "../../../turns/cancel-turn.ts";
import type { TurnCatalog } from "../../../turns/catalog.ts";
import type { RedeliverTurn } from "../../../turns/redeliver-turn.ts";
import type { RestartTurn } from "../../../turns/restart-turn.ts";
import type { CommandInput, CommandResult, CommandUseCase } from "../../model/command.ts";

export class ListTurns implements CommandUseCase {
  readonly ops = ["turn-list"];

  constructor(private readonly turnCatalog: TurnCatalog) {}

  execute(command: CommandInput): CommandResult {
    const rows = this.turnCatalog
      .list()
      .filter((turn) => {
        if (
          command.conversationId != null &&
          turn.state.conversationId !== Number(command.conversationId)
        )
          return false;
        if (command.scheduledOnly) return false;
        return true;
      })
      .map((turn) => ({
        id: turn.id,
        conversationId: turn.state.conversationId,
        loopId: turn.state.loopId,
        round: turn.state.loopRoundId,
        origin: turn.state.origin,
        status: turn.state.status,
        botId: turn.state.botId,
        createdAt: new Date(turn.state.createdAt).toISOString(),
        code: turn.state.errorCode,
        error: turn.state.errorText,
        result: turn.state.resultText,
      }));
    return { ok: true, rows };
  }
}

export class CancelTurnCommand implements CommandUseCase {
  readonly ops = ["turn-cancel"];

  constructor(private readonly cancelTurn: CancelTurn) {}

  async execute(command: CommandInput): Promise<CommandResult> {
    const outcome = await this.cancelTurn.execute({ turn: command.turn });
    return outcome.rejected
      ? { ok: false, refused: outcome.rejected, ...outcome }
      : { ...outcome, ok: true };
  }
}

export class RestartTurnCommand implements CommandUseCase {
  readonly ops = ["turn-restart"];

  constructor(private readonly restartTurn: RestartTurn) {}

  async execute(command: CommandInput): Promise<CommandResult> {
    const outcome = await this.restartTurn.execute({
      turn: command.turn,
      text: command.text ?? "",
    });
    return outcome.rejected
      ? { ok: false, refused: outcome.rejected, ...outcome }
      : { ...outcome, ok: true };
  }
}

export class RedeliverTurnCommand implements CommandUseCase {
  readonly ops = ["turn-redeliver"];

  constructor(private readonly redeliverTurn: RedeliverTurn) {}

  async execute(command: CommandInput): Promise<CommandResult> {
    const outcome = await this.redeliverTurn.execute({
      turn: command.turn,
      conversation: command.conversationId ?? null,
    });
    return outcome.rejected
      ? { ok: false, refused: outcome.rejected, ...outcome }
      : { ...outcome, ok: true };
  }
}
