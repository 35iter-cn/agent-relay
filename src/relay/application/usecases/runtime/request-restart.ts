import { now } from "../../../../shared/clock.ts";
import type { RestartRecord, RestartRepository } from "../../ports/runtime.ts";
import type { GetRestartActivity } from "./get-restart-activity.ts";

export class RequestRestart {
  constructor(
    private readonly restartStore: RestartRepository,
    private readonly restartActivity: GetRestartActivity,
    private readonly appendLog: (record: Record<string, unknown>) => void,
    private readonly waitMs: number,
  ) {}

  execute({
    waitMs,
    reason = "",
    by = "",
  }: { waitMs?: number; reason?: string; by?: string } = {}) {
    const previous = this.restartStore.get();
    const seq = Number(previous?.seq ?? 0) + 1;
    const at = now();
    const asked = Number(waitMs ?? this.waitMs ?? 0);
    const wait = Number.isFinite(asked) && asked > 0 ? asked : 0;
    const deadlineAt = wait > 0 ? at + wait : null;
    const record: RestartRecord = {
      seq,
      status: "pending",
      requestedAt: at,
      reason: String(reason ?? ""),
      waitMs: wait,
      deadlineAt,
      startedAt: null,
      completedAt: null,
      waitedMs: 0,
      finishedJobs: 0,
      error: null,
      by: String(by ?? ""),
      cancelledAt: null,
      cancelledBy: null,
    };
    this.restartStore.save(record);
    const busy = this.restartActivity.execute();
    const replaced = previous?.seq ?? null;
    this.appendLog({
      event: "restart-request",
      request: seq,
      replaced,
      waitMs: wait,
      active: busy.active,
      queued: busy.queued,
      deadlineAt,
    });
    return {
      request: seq,
      status: "pending",
      active: busy.active,
      queued: busy.queued,
      superseded: replaced,
      deadlineAt,
    };
  }
}
