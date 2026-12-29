export function makeCliIo() {
  const out: string[] = [];
  const err: string[] = [];
  let exitCode = 0;
  const io = {
    stdout: { write: (text: unknown) => (out.push(String(text)), true) },
    stderr: { write: (text: unknown) => (err.push(String(text)), true) },
    setExitCode: (code: number) => {
      exitCode = code;
    },
    exit: (code: number) => {
      exitCode = code;
    },
  };
  return {
    io,
    out,
    err,
    code: () => exitCode,
    reset: () => {
      out.length = 0;
      err.length = 0;
      exitCode = 0;
    },
  };
}
