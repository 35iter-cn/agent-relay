import { appendFileSync, mkdirSync } from "node:fs";
import { localDay } from "../../domain/shared/time.ts";
import type { Log } from "../../application/shared/log.ts";

export function createLog({
  write = (line: string) => process.stderr.write(line),
  now = () => Date.now(),
}: { write?: (line: string) => void; now?: () => number } = {}): Log {
  return function log(level: string, ...parts: unknown[]) {
    const line = JSON.stringify({
      ts: new Date(now()).toISOString(),
      level,
      msg: parts.map((part) => (typeof part === "string" ? part : JSON.stringify(part))).join(" "),
    });
    try {
      write(`${line}\n`);
    } catch {}
  };
}

export function appendDailyJsonl(
  dir: string,
  record: Record<string, unknown>,
  { now = () => Date.now() }: { now?: () => number } = {},
) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(
      `${dir}/${localDay(now())}.jsonl`,
      `${JSON.stringify({ ts: new Date(now()).toISOString(), ...record })}\n`,
      { mode: 0o600 },
    );
  } catch {}
}
