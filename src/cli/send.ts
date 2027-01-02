import type { RelayConfig } from "../infra/config/types.ts";
import { FileCommandQueue } from "../relay/adapters/commands/file-command-queue.ts";
import type { CommandInput, CommandResult } from "../relay/adapters/commands/model.ts";

const COMMAND_WAIT_MS = 20_000;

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
  const queue = new FileCommandQueue(config.commandDir());
  const file = queue.submit(command);
  const result = await queue.waitForResult(file, waitMs);
  return { delivered: result !== null, result, file };
}
