import type { CancelSchedule } from "./cancel-schedule.ts";
import type { CreateSchedule, ScheduleInput } from "./create-schedule.ts";
import type { FireSchedule } from "./fire-schedule.ts";
import type { StartDueSchedules } from "./start-due-schedules.ts";
import type { Schedule } from "../../../domain/schedules/model.ts";
import type { ScheduleRepository } from "../../ports/schedules.ts";

export type { ScheduleInput };

export class ScheduleService {
  constructor(
    private readonly scheduleStore: ScheduleRepository,
    private readonly createSchedule: CreateSchedule,
    private readonly cancelSchedule: CancelSchedule,
    private readonly fireSchedule: FireSchedule,
    private readonly startDueSchedules: StartDueSchedules,
  ) {}

  list(): Schedule[] {
    return this.scheduleStore.list();
  }

  byName(name: string): Schedule | null {
    return this.scheduleStore.byName(name);
  }

  schedule(input: ScheduleInput) {
    return this.createSchedule.execute(input);
  }

  cancel(name: string) {
    return this.cancelSchedule.execute(name);
  }

  async fire(schedule: Schedule): Promise<string> {
    return this.fireSchedule.execute(schedule);
  }

  async startDue(nowMs?: number): Promise<number> {
    return this.startDueSchedules.execute(nowMs);
  }
}
