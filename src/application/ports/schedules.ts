import type { Schedule } from "../../domain/schedules/model.ts";

export interface ScheduleRepository {
  byId(id: string): Schedule | null;
  byName(name: string): Schedule | null;
  list(): Schedule[];
  due(nowMs: number): Schedule[];
  nextId(): string;
  insert(schedule: Schedule): void;
  save(schedule: Schedule): void;
  countRecentForTarget(input: {
    conversationId: number | null;
    loopRoundId: number | null;
    sinceMs: number;
  }): number;
}
