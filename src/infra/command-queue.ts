import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { CommandInput, CommandQueue, CommandResult } from "../operations/model/command.ts";

const COMMAND_POLL_MS = 500;

export class FileCommandQueue implements CommandQueue {
  constructor(private readonly commandDir: string) {}

  listPending(): string[] {
    return readdirSync(this.commandDir)
      .filter((name) => name.endsWith(".json") && !name.endsWith(".result"))
      .sort();
  }

  filePath(name: string): string {
    return join(this.commandDir, name);
  }

  read(file: string): CommandInput {
    return JSON.parse(readFileSync(file, "utf8")) as CommandInput;
  }

  remove(file: string): void {
    unlinkSync(file);
  }

  writeResult(file: string, result: CommandResult): void {
    writeFileSync(`${file}.result`, JSON.stringify(result), { mode: 0o600 });
  }

  submit(command: CommandInput): string {
    mkdirSync(this.commandDir, { recursive: true, mode: 0o700 });
    const file = join(this.commandDir, `${Date.now()}-${process.pid}.json`);
    writeFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...command })}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    return file;
  }

  async waitForResult(file: string, waitMs: number): Promise<CommandResult | null> {
    const resultFile = `${file}.result`;
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline && !existsSync(resultFile)) {
      await new Promise((resolve) => setTimeout(resolve, COMMAND_POLL_MS));
    }
    if (!existsSync(resultFile)) return null;
    let result: CommandResult | null = null;
    try {
      result = JSON.parse(readFileSync(resultFile, "utf8")) as CommandResult;
    } catch {}
    try {
      unlinkSync(resultFile);
    } catch {}
    return result;
  }
}
