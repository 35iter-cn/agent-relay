import type { ScheduleStore } from "./store.ts";

export class CancelSchedule {
  constructor(
    private readonly scheduleStore: ScheduleStore,
    private readonly now: () => number,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  execute(name: string): { rejected?: string; schedule?: string } {
    const schedule = this.scheduleStore.byName(String(name ?? ""));
    if (!schedule) return { rejected: "unknown" };
    if (schedule.state.status !== "scheduled") return { rejected: "already-started" };
    schedule.markCancelled(this.now(), "cancelled");
    this.scheduleStore.save(schedule);
    this.appendLog({ event: "schedule-cancelled", schedule: schedule.id, name });
    return { schedule: schedule.id };
  }
}
