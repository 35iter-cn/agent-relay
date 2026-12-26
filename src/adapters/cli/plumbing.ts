import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDurationMs } from "../../domain/shared/duration.ts";
import { ioOf, type CliIo } from "./io.ts";
import type { RelayConfig } from "../../application/contracts/config.ts";
import type { CommandFile } from "../../application/contracts/services.ts";
import type { CliFlags, CommandPayload, DispatchResult } from "./types.ts";

const COMMAND_WAIT_MS = 20_000;
const COMMAND_POLL_MS = 500;

export const PROMPT_MAX_BYTES = 8 * 1024;
export const DEFAULT_GRACE_MS = 6 * 3_600_000;

export function jobCancelName(flags: CliFlags, positional: string[]): string {
  if (typeof flags.name === "string") return flags.name;
  return positional[0] ?? "";
}

export async function readStdinText(
  limit: number = PROMPT_MAX_BYTES,
  stream: AsyncIterable<unknown> = process.stdin,
): Promise<{ text: string; overflow: boolean }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    const room = limit + 1 - size;
    if (room <= 0) break;
    const slice = buf.subarray(0, room);
    chunks.push(slice);
    size += slice.length;
    if (size > limit) break;
  }
  return { text: Buffer.concat(chunks).toString("utf8"), overflow: size > limit };
}

export function promptPath(config: RelayConfig, name: unknown): string {
  return join(config.userPromptsDir, "jobs", String(name), "prompt.md");
}

export async function sendCommand(
  config: RelayConfig,
  command: CommandFile,
  {
    waitMs = COMMAND_WAIT_MS,
    sleep = (ms: number) => new Promise<unknown>((resolve) => setTimeout(resolve, ms)),
  }: { waitMs?: number; sleep?: (ms: number) => Promise<unknown> } = {},
): Promise<DispatchResult> {
  const dir = config.commandDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${Date.now()}-${process.pid}.json`);
  const resultFile = `${file}.result`;
  writeFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...command })}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && !existsSync(resultFile)) await sleep(COMMAND_POLL_MS);
  let result: CommandPayload | null = null;
  if (existsSync(resultFile)) {
    try {
      result = JSON.parse(readFileSync(resultFile, "utf8")) as CommandPayload;
    } catch {}
    try {
      unlinkSync(resultFile);
    } catch {}
  }
  return { delivered: result !== null, result, file };
}

/**
 * What the daemon said, or null when it did not answer. Every command handler reads the
 * payload from here: `sendCommand` returns `{delivered, result, file}`, and the fields a
 * command produces live inside `result` — a handler that reads `sent.rows` finds nothing
 * and reports success anyway.
 */
export function payloadOf(sent: DispatchResult | null | undefined): CommandPayload | null {
  return sent?.result ?? null;
}

/**
 * The one place a command result becomes an exit code. `refused` is the daemon's own
 * word for "I did not do it"; an `ok: false` without one is the same fact under a
 * different shape, and neither may be printed as success.
 */
export function reportSent(
  sent: DispatchResult | null | undefined,
  word: string | ((payload: CommandPayload | null) => string),
  io: CliIo = ioOf(),
): boolean {
  const payload = payloadOf(sent);
  const refused = payload?.refused ?? (payload && payload.ok === false ? "failed" : null);
  if (refused) {
    io.stderr.write(`refused: ${refused}\n`);
    io.setExitCode(3);
    return false;
  }
  if (!sent?.delivered) {
    io.stdout.write("pending\n");
    io.setExitCode(1);
    return false;
  }
  const text = typeof word === "function" ? word(payload) : word;
  io.stdout.write(`${text}\n`);
  io.setExitCode(0);
  return true;
}

/** A read command: print the daemon's rows, or say honestly why there are none. */
export function reportRows(sent: DispatchResult | null | undefined, io: CliIo = ioOf()): boolean {
  const payload = payloadOf(sent);
  if (payload?.refused) {
    io.stderr.write(`refused: ${payload.refused}\n`);
    io.setExitCode(3);
    return false;
  }
  if (!sent?.delivered) {
    io.stdout.write("pending\n");
    io.setExitCode(1);
    return false;
  }
  const lines = payload?.rows ?? [];
  if (!Array.isArray(lines)) {
    io.stderr.write("refused: bad-result\n");
    io.setExitCode(3);
    return false;
  }
  io.stdout.write(`${lines.join("\n")}${lines.length ? "\n" : ""}`);
  io.setExitCode(0);
  return true;
}

export function dueFrom(flags: CliFlags, nowMs: number = Date.now()): string | null {
  if (typeof flags.at === "string") {
    const at = Date.parse(flags.at);
    return Number.isFinite(at) ? new Date(at).toISOString() : null;
  }
  if (flags.in !== undefined) {
    const ms = parseDurationMs(flags.in);
    return ms === null ? null : new Date(nowMs + ms).toISOString();
  }
  return null;
}

/**
 * `--text <text>` / `--text @file` / `--text -`. The last form reads stdin, which is
 * how a reporter pipes a long body without writing a temp file first.
 */
export async function readNoticeText(
  value: unknown,
  { stdin = process.stdin }: { stdin?: AsyncIterable<unknown> } = {},
): Promise<{ text: string; error?: undefined } | { error: string; text?: undefined }> {
  const spec = typeof value === "string" ? value : "";
  if (spec === "-") {
    const { text } = await readStdinText(Number.MAX_SAFE_INTEGER, stdin);
    return { text: text.trim() };
  }
  if (spec.startsWith("@")) {
    const file = spec.slice(1).trim();
    if (!file) return { error: "text-required" };
    try {
      return { text: readFileSync(file, "utf8").trim() };
    } catch {
      return { error: "text-file-unreadable" };
    }
  }
  return { text: spec.trim() };
}
