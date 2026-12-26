import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function readJson<T = unknown>(file: string, fallback: T | null = null): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/**
 * Write one file atomically: a reader either sees the previous complete document or the
 * new one, never a truncated mix. `pretty: false` drops the indentation — a machine-read
 * file pays two extra megabytes of encoding and I/O for whitespace nobody reads.
 */
export function writeJsonAtomic(
  file: string,
  value: unknown,
  { pretty = true }: { pretty?: boolean } = {},
) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  const text = `${pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value)}\n`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}
