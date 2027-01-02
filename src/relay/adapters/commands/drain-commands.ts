import { log } from "../../../shared/log.ts";
import { errorMessage } from "../../../shared/errors.ts";
import { parseAt } from "../../../shared/time.ts";
import { now as clockNow } from "../../../shared/clock.ts";
import type { CommandInput, CommandQueue, CommandResult } from "./model.ts";
import type { DispatchCommand } from "./dispatch-command.ts";

const COMMAND_TTL_MS = 10 * 60_000;

export class DrainCommands {
  constructor(
    private readonly commandQueue: CommandQueue,
    private readonly dispatchCommand: DispatchCommand,
    private readonly exitProcess: (code: number) => void,
  ) {}

  async execute(): Promise<number> {
    let names: string[] = [];
    try {
      names = this.commandQueue.listPending();
    } catch {
      return 0;
    }
    let handled = 0;
    for (const name of names) {
      const file = this.commandQueue.filePath(name);
      let command: CommandInput | null = null;
      try {
        command = this.commandQueue.read(file);
      } catch {}
      try {
        this.commandQueue.remove(file);
      } catch {}
      if (!command) continue;
      const writtenAt = parseAt(command.at);
      if (writtenAt == null || clockNow() - writtenAt > COMMAND_TTL_MS) continue;
      let result: CommandResult;
      try {
        result = await this.dispatchCommand.execute(command);
      } catch (error) {
        log("error", "command", errorMessage(error));
        result = { ok: false, refused: "failed" };
      }
      try {
        this.commandQueue.writeResult(file, result);
      } catch (error) {
        log("warn", "command-result", errorMessage(error));
      }
      handled += 1;
      if (command.op === "stop") this.exitProcess(0);
    }
    return handled;
  }
}
