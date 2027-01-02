import { log } from "../../../../shared/log.ts";
import type { DeliveryService } from "../delivery/service.ts";
import type { TurnCatalog } from "./catalog.ts";
import type { TurnDeliveryFlow } from "./delivery-flow.ts";
import { now as clockNow } from "../../../../shared/clock.ts";

export class RecoverTurns {
  constructor(
    private readonly turnCatalog: TurnCatalog,
    private readonly delivery: DeliveryService,
    private readonly turnDeliveryFlow: TurnDeliveryFlow,
    private readonly instanceId: string,
    private readonly probeAlive: (pid: unknown) => boolean,
    private readonly kill: (pid: number, signal?: string) => void,
  ) {}

  async execute(): Promise<number> {
    let touched = 0;
    for (const turn of this.turnCatalog.listNonFinished()) {
      if (turn.state.instanceId === this.instanceId) continue;
      if (turn.state.status === "queued") {
        touched += 1;
        continue;
      }
      if (turn.state.status === "running") {
        const lease = turn.state.lease;
        if (lease?.pid && this.probeAlive(lease.pid)) {
          if (lease.poolId) {
            log("warn", "orphan-pool", lease.poolId, lease.pid);
          } else if (this.kill && !lease.startTicks) {
            try {
              this.kill(lease.pid);
            } catch {}
          }
        }
        const now = clockNow();
        turn.state.status = "queued";
        turn.state.lease = null;
        turn.state.retryAt = null;
        turn.state.updatedAt = now;
        turn.state.auto = "boot-resume";
        this.turnCatalog.save(turn);
        touched += 1;
        continue;
      }
      if (turn.state.status === "answered") {
        const delivery = this.delivery.byTurn(turn.id);
        if (delivery) {
          void this.turnDeliveryFlow.deliverExisting(turn, delivery.id);
        } else {
          turn.markFailed({ at: clockNow(), errorCode: "E4002", errorText: "no-delivery" });
          this.turnCatalog.save(turn);
        }
        touched += 1;
        continue;
      }
      if (turn.state.status === "retrying") {
        const delivery = this.delivery.byTurn(turn.id);
        if (delivery) void this.turnDeliveryFlow.deliverExisting(turn, delivery.id);
        touched += 1;
      }
    }
    return touched;
  }
}
