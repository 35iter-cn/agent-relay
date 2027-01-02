import type { GetRestart } from "../../../application/usecases/runtime/get-restart.ts";
import type { CancelRestart } from "../../../application/usecases/runtime/cancel-restart.ts";
import type { RequestRestart } from "../../../application/usecases/runtime/request-restart.ts";
import type { CommandInput, CommandResult, CommandUseCase } from "../model.ts";

export class RequestRestartCommand implements CommandUseCase {
  constructor(private readonly requestRestart: RequestRestart) {}

  execute(command: CommandInput): CommandResult {
    const waitMs = command.waitMs != null ? Number(command.waitMs) : undefined;
    const outcome = this.requestRestart.execute({
      waitMs,
      reason: command.reason ?? "",
      by: command.by ?? "",
    });
    return { ...outcome, ok: true };
  }
}

export class CancelRestartCommand implements CommandUseCase {
  constructor(private readonly cancelRestart: CancelRestart) {}

  execute(command: CommandInput): CommandResult {
    const outcome = this.cancelRestart.execute({ by: command.by ?? "" });
    return outcome.rejected
      ? { ok: false, refused: outcome.rejected, ...outcome }
      : { ...outcome, ok: true };
  }
}

export class ShowRestartStatus implements CommandUseCase {
  constructor(private readonly getRestart: GetRestart) {}

  execute(): CommandResult {
    return { ok: true, restart: this.getRestart.execute() };
  }
}
