import { readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandInput } from "./command-types.ts";

export interface CommandFiles {
  commandFilePath(dir: string, name: string): string;
  listCommandFiles(dir: string): string[];
  readCommandJson(file: string): CommandInput;
  removeCommandFile(file: string): void;
  writeCommandResult(file: string, result: unknown): void;
}

export function createCommandFiles(): CommandFiles {
  return {
    commandFilePath: (dir, name) => join(dir, name),
    listCommandFiles(dir) {
      return readdirSync(dir)
        .filter((name) => name.endsWith(".json") && !name.endsWith(".result"))
        .sort();
    },
    readCommandJson(file) {
      return JSON.parse(readFileSync(file, "utf8")) as CommandInput;
    },
    removeCommandFile(file) {
      unlinkSync(file);
    },
    writeCommandResult(file, result) {
      writeFileSync(`${file}.result`, JSON.stringify(result), { mode: 0o600 });
    },
  };
}
