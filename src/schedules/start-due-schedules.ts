import type { TurnEvents } from "../turns/events.ts";
import type { FireSchedule } from "./fire-schedule.ts";
import type { ScheduleStore } from "./store.ts";

export class StartDueSchedules {
  constructor(
    private readonly scheduleStore: ScheduleStore,
    private readonly fireSchedule: FireSchedule,
    private readonly now: () => number,
    private readonly turnEvents: TurnEvents,
  ) {}

  async execute(nowMs: number = this.now()): Promise<number> {
    let touched = 0;
    const due = this.scheduleStore.due(nowMs);
    for (const schedule of due) {
      const outcome = await this.fireSchedule.execute(schedule);
      if (outcome !== "waiting") touched += 1;
    }
    if (touched) this.turnEvents.requestDrain();
    return touched;
  }
}
