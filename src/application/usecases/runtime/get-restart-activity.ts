import type { TurnCatalog } from "../turns/catalog.ts";

export class GetRestartActivity {
  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly settleMs: number,
  ) {}

  execute() {
    return this.turnCatalog.busyCountsWithin(this.settleMs);
  }
}
