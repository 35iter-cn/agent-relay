import { spawn } from "node:child_process";
import { errorMessage } from "../../domain/shared/errors.ts";
import type { CommandResult } from "./types.ts";

export type { CommandResult, RunCommand } from "./types.ts";

/**
 * Run one supervisor command and resolve `{code, stdout, stderr}`. Nothing throws: a
 * supervisor that is missing or refuses is a fact the adapter reports, not a crash the
 * CLI has to catch. `spawn` is injectable so a test never touches a real systemctl.
 */
export function runCommand(
  args: string[],
  { spawn: spawnFn = spawn }: { spawn?: typeof spawn } = {},
): Promise<CommandResult> {
  return new Promise<CommandResult>((resolve) => {
    let child;
    try {
      child = spawnFn(args[0], args.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: 127, stdout: "", stderr: errorMessage(error) });
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: unknown) => (stdout += String(chunk)));
    child.stderr?.on("data", (chunk: unknown) => (stderr += String(chunk)));
    child.on("error", (error: unknown) =>
      resolve({ code: 127, stdout, stderr: errorMessage(error) }),
    );
    child.on("close", (code: number | null) => resolve({ code: code ?? 0, stdout, stderr }));
  });
}
