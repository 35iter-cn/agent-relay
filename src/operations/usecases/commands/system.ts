import type { TurnCatalog } from "../../../turns/catalog.ts";
import type { CommandResult, CommandUseCase } from "../../model/command.ts";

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
