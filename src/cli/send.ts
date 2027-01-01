import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RelayConfig } from "../infra/config/types.ts";
import type { CommandInput, CommandResult } from "../operations/command-types.ts";

const COMMAND_WAIT_MS = 20_000;
const COMMAND_POLL_MS = 500;

export interface SendResult {
  delivered: boolean;
  result: CommandResult | null;
  file: string;
}

export async function sendCommand(
  config: RelayConfig,
  command: CommandInput,
  { waitMs = COMMAND_WAIT_MS }: { waitMs?: number } = {},
): Promise<SendResult> {
  const dir = config.commandDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${Date.now()}-${process.pid}.json`);
  const resultFile = `${file}.result`;
  writeFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...command })}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && !existsSync(resultFile)) {
    await new Promise((resolve) => setTimeout(resolve, COMMAND_POLL_MS));
  }
  let result: CommandResult | null = null;
  if (existsSync(resultFile)) {
    try {
      result = JSON.parse(readFileSync(resultFile, "utf8")) as CommandResult;
    } catch {}
    try {
      unlinkSync(resultFile);
    } catch {}
  }
  return { delivered: result !== null, result, file };
}
