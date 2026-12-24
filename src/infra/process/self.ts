import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The path to index.ts itself, pinned to this module's location (src/infra/shared/): checkout runs,
 * package runs, and symlinked invocations all resolve to the same executable. Do not read
 * `process.argv[1]` — the invoked path; a worktree daemon would point its worker at another checkout.
 */
const CLI_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "bootstrap", "main.ts");

/** The argv prefix needed to launch this program: the runtime + index.ts's own path. */
export function selfCommand({ execPath = process.execPath, cliPath = CLI_PATH }: { execPath?: string; cliPath?: string } = {}): [string, string] {
  return [execPath, cliPath];
}