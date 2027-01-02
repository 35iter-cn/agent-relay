import type { RestartService } from "../../restart.ts";
import type { CommandInput, CommandResult, CommandUseCase } from "../../model/command.ts";

export class RequestRestartCommand implements CommandUseCase {
  readonly ops = ["restart"];

  constructor(private readonly restart: RestartService) {}

  execute(command: CommandInput): CommandResult {
    const waitMs = command.waitMs != null ? Number(command.waitMs) : undefined;
    const outcome = this.restart.requestRestart({
      waitMs,
      reason: command.reason ?? "",
      by: command.by ?? "",
    });
    return { ...outcome, ok: true };
  }
}

export class CancelRestartCommand implements CommandUseCase {
  readonly ops = ["restart-cancel"];

  constructor(private readonly restart: RestartService) {}

  execute(command: CommandInput): CommandResult {
    const outcome = this.restart.cancelRestart({ by: command.by ?? "" });
    return outcome.rejected
      ? { ok: false, refused: outcome.rejected, ...outcome }
      : { ...outcome, ok: true };
  }
}

export class ShowRestartStatus implements CommandUseCase {
  readonly ops = ["restart-status"];

  constructor(private readonly restart: RestartService) {}

  execute(): CommandResult {
    return { ok: true, restart: this.restart.get() };
  }
}
