export interface CliIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  setExitCode(code: number): void;
  exit(code: number): void;
}

export function ioOf(overrides: Partial<CliIo> = {}): CliIo {
  const processIo: CliIo = {
    stdout: process.stdout,
    stderr: process.stderr,
    setExitCode(code: number) {
      process.exitCode = code;
    },
    exit(code: number) {
      process.exit(code);
    },
  };
  return { ...processIo, ...overrides };
}

export function refuse(reason: string, io: CliIo = ioOf()): void {
  io.stderr.write(`refused: ${reason}\n`);
  io.setExitCode(3);
}
