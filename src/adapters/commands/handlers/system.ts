import type { TurnCatalog } from "../../../application/usecases/turns/catalog.ts";
import type { CommandResult, CommandUseCase } from "../model.ts";

export class GetStatusInfo implements CommandUseCase {
  constructor(private readonly turnCatalog: TurnCatalog) {}

  execute(): CommandResult {
    return { ok: true, turns: this.turnCatalog.busyCounts() };
  }
}

export class StopDaemon implements CommandUseCase {
  execute(): CommandResult {
    return { ok: true };
  }
}
