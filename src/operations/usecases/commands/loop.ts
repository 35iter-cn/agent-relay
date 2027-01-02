import type { LoopRoundCatalog } from "../../../loops/catalog.ts";
import type { CreateLoop } from "../../../loops/create-loop.ts";
import type { DeleteLoop } from "../../../loops/delete-loop.ts";
import type { RunLoopRound } from "../../../loops/run-loop-round.ts";
import type { SetLoopState } from "../../../loops/set-loop-state.ts";
import type { UpdateLoop } from "../../../loops/update-loop.ts";
import type { SlackWorkspace } from "../../../slack/adapters/workspace.ts";
import type { TurnCatalog } from "../../../turns/catalog.ts";
import type { CommandInput, CommandResult, CommandUseCase } from "../../model/command.ts";

export class ListLoops implements CommandUseCase {
  readonly ops = ["loop-list"];

  constructor(private readonly loopRoundCatalog: LoopRoundCatalog) {}

  execute(): CommandResult {
    return {
      ok: true,
      loops: this.loopRoundCatalog.list().map((loop) => ({
        id: loop.id,
        title: loop.title,
        cron: loop.cron,
        state: loop.state,
        botId: loop.botId,
        lastRound: loop.lastRound,
        lastRunAt: loop.lastRunAt == null ? null : new Date(loop.lastRunAt).toISOString(),
        lastOutcome: loop.lastOutcome,
        failStreak: loop.failStreak,
      })),
    };
  }
}

export class CreateLoopCommand implements CommandUseCase {
  readonly ops = ["loop-create"];

  constructor(
    private readonly slackWorkspace: SlackWorkspace,
    private readonly createLoop: CreateLoop,
  ) {}

  private botExists(botId: string): boolean {
    const bots = this.slackWorkspace.bots;
    if (!bots || !Object.keys(bots).length) return true;
    return Boolean(bots[botId]);
  }

  execute(command: CommandInput): CommandResult {
    const botId = String(command.botId ?? "").trim();
    if (!botId) return { ok: false, refused: "bot-required" };
    if (!this.botExists(botId)) return { ok: false, refused: "unknown-bot" };
    const outcome = this.createLoop.execute({
      id: command.id,
      title: command.title ?? null,
      cron: command.cron,
      botId,
      createdBy: command.by ?? null,
    });
    return outcome.refused
      ? { ok: false, refused: outcome.refused, ...outcome }
      : { ...outcome, ok: true };
  }
}

export class RunLoopCommand implements CommandUseCase {
  readonly ops = ["loop-run"];

  constructor(
    private readonly loopRoundCatalog: LoopRoundCatalog,
    private readonly turnCatalog: TurnCatalog,
    private readonly runLoopRound: RunLoopRound,
  ) {}

  execute(command: CommandInput): CommandResult {
    const loop = this.loopRoundCatalog.get(String(command.id ?? ""));
    if (!loop) return { ok: false, refused: "not-found" };
    if (loop.state === "deleted") return { ok: false, refused: "deleted" };
    if (this.turnCatalog.activeForLoop(loop.id)) return { ok: false, refused: "busy" };
    const turn = this.runLoopRound.execute(loop, { trigger: "manual" });
    return { ok: true, id: loop.id, turn: turn?.id ?? null };
  }
}

export class SetLoopStateCommand implements CommandUseCase {
  readonly ops = ["loop-state"];

  constructor(private readonly setLoopState: SetLoopState) {}

  execute(command: CommandInput): CommandResult {
    const outcome = this.setLoopState.execute(
      String(command.id ?? ""),
      String(command.state ?? ""),
    );
    return outcome.refused
      ? { ok: false, refused: outcome.refused, ...outcome }
      : { ...outcome, ok: true };
  }
}

export class UpdateLoopCommand implements CommandUseCase {
  readonly ops = ["loop-update"];

  constructor(private readonly updateLoop: UpdateLoop) {}

  execute(command: CommandInput): CommandResult {
    const outcome = this.updateLoop.execute({
      id: String(command.id ?? ""),
      ...(command.cron !== undefined ? { cron: command.cron } : {}),
      ...(command.title !== undefined ? { title: command.title } : {}),
      ...(command.botId !== undefined ? { botId: String(command.botId ?? "") } : {}),
    });
    return outcome.refused
      ? { ok: false, refused: outcome.refused, ...outcome }
      : { ...outcome, ok: true };
  }
}

export class DeleteLoopCommand implements CommandUseCase {
  readonly ops = ["loop-delete"];

  constructor(private readonly deleteLoop: DeleteLoop) {}

  execute(command: CommandInput): CommandResult {
    const outcome = this.deleteLoop.execute(String(command.id ?? ""));
    return outcome.refused
      ? { ok: false, refused: outcome.refused, ...outcome }
      : { ...outcome, ok: true };
  }
}
