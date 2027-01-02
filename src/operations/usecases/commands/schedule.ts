import type { CancelSchedule } from "../../../schedules/cancel-schedule.ts";
import type { CreateSchedule } from "../../../schedules/create-schedule.ts";
import type { ScheduleService } from "../../../schedules/service.ts";
import type { CommandInput, CommandResult, CommandUseCase } from "../../model/command.ts";

export class CreateScheduleCommand implements CommandUseCase {
  readonly ops = ["schedule-create"];

  constructor(
    private readonly createSchedule: CreateSchedule,
    private readonly appendLog: (record: Record<string, unknown>) => void,
  ) {}

  execute(command: CommandInput): CommandResult {
    const outcome = this.createSchedule.execute({
      name: command.name,
      prompt: command.prompt,
      dueAt: command.dueAt,
      join: command.join,
      graceMs: command.graceMs,
      conversationId: command.conversationId ?? null,
      roundId: command.targetRoundId ?? command.roundId ?? null,
      originDepth: 0,
    });
    this.appendLog({
      event: "command-schedule",
      ...outcome,
      name: String(command.name ?? ""),
      source: command.identitySource ?? null,
    });
    return outcome.rejected
      ? { ok: false, refused: outcome.rejected, ...outcome }
      : { ...outcome, ok: true };
  }
}

export class ListSchedules implements CommandUseCase {
  readonly ops = ["schedule-list"];

  constructor(private readonly schedules: ScheduleService) {}

  execute(): CommandResult {
    const rows = this.schedules.list().map((schedule) => ({
      id: schedule.id,
      name: schedule.state.name,
      kind: schedule.state.kind,
      status: schedule.state.status,
      dueAt: schedule.state.dueAt == null ? null : new Date(schedule.state.dueAt).toISOString(),
      conversationId: schedule.state.targetConversationId,
      roundId: schedule.state.targetLoopRoundId,
      turn: schedule.state.firedTurnId,
      code: schedule.state.errorCode,
    }));
    return { ok: true, rows };
  }
}

export class CancelScheduleCommand implements CommandUseCase {
  readonly ops = ["schedule-cancel"];

  constructor(private readonly cancelSchedule: CancelSchedule) {}

  execute(command: CommandInput): CommandResult {
    const outcome = this.cancelSchedule.execute(String(command.name ?? ""));
    return outcome.rejected
      ? { ok: false, refused: outcome.rejected, ...outcome }
      : { ...outcome, ok: true };
  }
}
