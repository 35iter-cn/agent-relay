import { HELP_HINT } from "../infra/shared/refuse.ts";

export interface CliIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  setExitCode(code: number): void;
  exit(code: number): void;
}

export function ioOf(deps: any = {}): CliIo {
  const io = deps?.io ?? {};
  return {
    stdout: io.stdout ?? process.stdout,
    stderr: io.stderr ?? process.stderr,
    setExitCode: io.setExitCode ?? ((code: number) => {
      process.exitCode = code;
    }),
    exit: io.exit ?? ((code: number) => process.exit(code)),
  };
}

export function refuse(reason: string, { hint = true, io = ioOf() }: { hint?: boolean; io?: CliIo } = {}) {
  io.stderr.write(`refused: ${reason}\n`);
  if (hint) io.stderr.write(`${HELP_HINT}\n`);
  io.setExitCode(3);
}
