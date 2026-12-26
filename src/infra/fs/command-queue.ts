import type { CommandFilePort } from "../../application/contracts/persistence.ts";
import { readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandFile } from "../../application/contracts/services.ts";

export function listCommandFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();
}

export function commandFilePath(dir: string, name: string): string {
  return join(dir, name);
}

export function readCommandJson(file: string): CommandFile {
  return JSON.parse(readFileSync(file, "utf8")) as CommandFile;
}

export function removeCommandFile(file: string): void {
  unlinkSync(file);
}

export function writeCommandResult(file: string, result: unknown): void {
  writeFileSync(`${file}.result`, JSON.stringify(result), { mode: 0o600 });
}

export function createCommandFilePort(): CommandFilePort {
  return {
    commandFilePath,
    listCommandFiles,
    readCommandJson,
    removeCommandFile,
    writeCommandResult,
  };
}
