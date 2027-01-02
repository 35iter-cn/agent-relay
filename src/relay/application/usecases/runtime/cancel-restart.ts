import { now } from "../../../../shared/clock.ts";
import type { RestartRepository } from "../../ports/runtime.ts";

export class CancelRestart {
  constructor(
    private readonly restartStore: RestartRepository,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  execute({ by = "" }: { by?: string } = {}) {
    const req = this.restartStore.get();
    if (!req) return { rejected: "nothing-pending" };
    if (req.status === "stopping") return { rejected: "already-stopping" };
    if (req.status !== "pending") return { rejected: "nothing-pending" };
    req.status = "cancelled";
    req.cancelledBy = String(by ?? "");
    req.cancelledAt = now();
    this.restartStore.save(req);
    this.appendLog({ event: "restart-cancel", request: req.seq, by: req.cancelledBy });
    return { request: req.seq, outcome: "cancelled" };
  }
}
