import type { TurnCatalog } from "./catalog.ts";
import type { TurnDeliveryFlow } from "./delivery-flow.ts";
import type { TurnEvents } from "./events.ts";
import type { TurnWatchdog } from "./watchdog.ts";

export class TickTurns {
  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly turnDeliveryFlow: TurnDeliveryFlow,
    private readonly turnWatchdog: TurnWatchdog,
    private readonly turnEvents: TurnEvents,
    private readonly now: () => number,
  ) {}

  async execute(nowMs: number = this.now()): Promise<void> {
    await this.turnDeliveryFlow.retryDueDeliveries(nowMs);
    this.retryQueued(nowMs);
    await this.turnWatchdog.checkStalls(nowMs);
    await this.turnWatchdog.checkLoopHealth(nowMs);
    this.turnEvents.requestDrain();
  }

  private retryQueued(nowMs: number): void {
    for (const turn of this.turnCatalog.queued()) {
      if (turn.state.retryAt == null) continue;
      if (turn.state.retryAt > nowMs) continue;
      turn.state.retryAt = null;
      this.turnCatalog.save(turn);
    }
  }
}
