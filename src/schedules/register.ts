import { asClass, type AwilixContainer } from "awilix";
import { ScheduleStore } from "./store.ts";
import { FireSchedule } from "./fire-schedule.ts";
import { CreateSchedule } from "./create-schedule.ts";
import { CancelSchedule } from "./cancel-schedule.ts";
import { StartDueSchedules } from "./start-due-schedules.ts";
import { ScheduleService } from "./service.ts";

export function registerSchedules(container: AwilixContainer): void {
  container.register({
    scheduleStore: asClass(ScheduleStore).singleton(),
    fireSchedule: asClass(FireSchedule).singleton(),
    createSchedule: asClass(CreateSchedule).singleton(),
    cancelSchedule: asClass(CancelSchedule).singleton(),
    startDueSchedules: asClass(StartDueSchedules).singleton(),
    schedules: asClass(ScheduleService).singleton(),
  });
}
