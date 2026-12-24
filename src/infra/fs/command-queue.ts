import { readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function listCommandFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
}

export function commandFilePath(dir: string, name: string): string {
  return join(dir, name);
}

export function readCommandJson(file: string): any {
  return JSON.parse(readFileSync(file, "utf8"));
}

export function removeCommandFile(file: string): void {
  unlinkSync(file);
}

export function writeCommandResult(file: string, result: unknown): void {
  writeFileSync(`${file}.result`, JSON.stringify(result), { mode: 0o600 });
}
