export type Log = (level: string, ...args: unknown[]) => void;

const silent: Log = () => {};
let sink: Log = silent;

export function setLog(next: Log): Log {
  const previous = sink;
  sink = next;
  return previous;
}

export function log(level: string, ...args: unknown[]): void {
  sink(level, ...args);
}
