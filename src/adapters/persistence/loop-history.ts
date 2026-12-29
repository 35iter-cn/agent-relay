import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const MAX_ROUNDS_KEPT = 50;
export const HISTORY_RETENTION_MS = 90 * 86_400_000;

export interface RoundEntry {
  runId?: string;
  at?: string;
  loopId?: string;
  round?: number;
  roundId?: number | null;
  agentSessionId?: string | null;
  sessionFile?: string | null;
  trigger?: string | null;
  jobId?: string | null;
  key?: string | null;
  bot?: string | null;
  messageId?: string | null;
  outcome?: string | null;
  error?: string | null;
  output?: string;
  lateMs?: number | null;
}

export function loopHistoryFile(dir: string, loopId: string): string {
  return join(dir, `${loopId}.jsonl`);
}

export function appendRound(dir: string, loopId: string, entry: unknown): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(loopHistoryFile(dir, loopId), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

export function readRoundLines(file: string): RoundEntry[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line) as RoundEntry | null;
      } catch {
        return null;
      }
    })
    .filter((entry): entry is RoundEntry => Boolean(entry));
}

export function listRounds(
  dir: string,
  loopId: string,
  { limit = 20 }: { limit?: number } = {},
): RoundEntry[] {
  return readRoundLines(loopHistoryFile(dir, loopId)).slice(-limit).reverse();
}

export function findRound(dir: string, runId: unknown): RoundEntry | null {
  const id = String(runId ?? "");
  if (!id) return null;
  const loopId = id.replace(/-r\d+$/, "");
  return readRoundLines(loopHistoryFile(dir, loopId)).find((entry) => entry.runId === id) ?? null;
}

export function pruneHistory(
  dir: string,
  nowMs: number = Date.now(),
  {
    retentionMs = HISTORY_RETENTION_MS,
    maxRounds = MAX_ROUNDS_KEPT,
  }: { retentionMs?: number; maxRounds?: number } = {},
): number {
  if (!existsSync(dir)) return 0;
  let touched = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    const file = join(dir, name);
    const kept = readRoundLines(file)
      .filter((entry) => {
        const at = Date.parse(entry?.at ?? "");
        return Number.isFinite(at) && nowMs - at <= retentionMs;
      })
      .slice(-maxRounds);
    if (!kept.length) {
      try {
        unlinkSync(file);
        touched += 1;
      } catch {}
      continue;
    }
    const body = `${kept.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
    try {
      if (Buffer.byteLength(body) === statSync(file).size && readFileSync(file, "utf8") === body)
        continue;
      const tmp = `${file}.tmp-${process.pid}`;
      writeFileSync(tmp, body, { mode: 0o600 });
      renameSync(tmp, file);
      touched += 1;
    } catch {}
  }
  return touched;
}
export function removeLoopHistory(dir: string, loopId: string): void {
  unlinkSync(loopHistoryFile(dir, loopId));
}
