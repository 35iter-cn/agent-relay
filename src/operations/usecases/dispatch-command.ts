import { log } from "../../shared/log.ts";
import type { CommandInput, CommandResult, CommandUseCase } from "../model/command.ts";

export class DispatchCommand {
  private readonly handlers: Map<string, CommandUseCase>;

  constructor(commandHandlers: Record<string, CommandUseCase>) {
    this.handlers = new Map(Object.entries(commandHandlers));
  }

  async execute(command: CommandInput): Promise<CommandResult> {
    const op = String(command.op ?? "");
    const handler = this.handlers.get(op);
    if (!handler) {
      log("warn", "command-unknown", op, "ignored");
      return { ok: false, refused: "unknown-command" };
    }
    return await handler.execute(command);
  }
}
