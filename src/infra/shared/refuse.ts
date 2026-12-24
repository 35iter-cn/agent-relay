// Every refusal the CLI makes ends with the same one line, so a wrong command is never a
// dead end: the reason comes first, then where to read the rest.
export const HELP_HINT = "hint: agent-relay --help";

export function refuse(reason: string, { hint = true }: { hint?: boolean } = {}) {
  process.stderr.write(`refused: ${reason}\n`);
  if (hint) process.stderr.write(`${HELP_HINT}\n`);
  process.exitCode = 3;
}
