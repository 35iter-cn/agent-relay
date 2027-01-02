import type { ScheduleRepository } from "../../ports/schedules.ts";
import { now } from "../../../../shared/clock.ts";

export class CancelSchedule {
  constructor(
    private readonly scheduleStore: ScheduleRepository,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  execute(name: string): { rejected?: string; schedule?: string } {
    const schedule = this.scheduleStore.byName(String(name ?? ""));
    if (!schedule) return { rejected: "unknown" };
    if (schedule.state.status !== "scheduled") return { rejected: "already-started" };
    schedule.markCancelled(now(), "cancelled");
    this.scheduleStore.save(schedule);
    this.appendLog({ event: "schedule-cancelled", schedule: schedule.id, name });
    return { schedule: schedule.id };
  }
}
