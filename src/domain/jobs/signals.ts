#!/usr/bin/env bun
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

export const TAIL_BYTES = 256 * 1024;
export const TAIL_MAX_BYTES = 2 * 1024 * 1024;
export const TOOL_GRACE_MS = 60_000;

const HEAD_CHARS = 120;
const FAILED = (reason: unknown) => ({ ok: false, reason });

export function headOfArgs(args: unknown): string {
  const value: any = args ?? {};
  const raw = typeof value.command === "string" ? value.command.split("\n").find((line: any) => line.trim()) ?? "" : typeof value.path === "string" ? value.path : JSON.stringify(value);
  const head = String(raw).trim();
  return head.length > HEAD_CHARS ? `${head.slice(0, HEAD_CHARS)}…` : head;
}

export function assertHead(toolCall: any): string {
  return headOfArgs(toolCall?.arguments);
}

export function declaredTimeoutMs(open: any): number | null {
  const declared = (open?.tools ?? []).map((tool: any) => tool.declaredMs).filter((ms: any) => Number.isFinite(ms) && ms > 0);
  return declared.length ? Math.max(...declared) : null;
}

function parseEntry(line: string): any {
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

function readChunk(fd: number, start: number, length: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  const read = readSync(fd, buffer, 0, length, start);
  return buffer.subarray(0, read);
}

function scanChunk(text: string, start: number) {
  const lines = text.split("\n");
  if (start > 0) lines.shift();
  const closed = new Set();
  let lastEntryAt = null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const entry = parseEntry(lines[index]);
    if (!entry) continue;
    if (lastEntryAt === null && entry.type === "message") {
      const at = Date.parse(entry.timestamp ?? "");
      if (Number.isFinite(at)) lastEntryAt = at;
    }
    const message = entry.type === "message" ? entry.message : null;
    if (!message) continue;
    if (message.role === "toolResult") {
      if (message.toolCallId) closed.add(message.toolCallId);
      continue;
    }
    if (message.role !== "assistant") continue;
    const calls = Array.isArray(message.content) ? message.content.filter((block: any) => block && block.type === "toolCall") : [];
    const open = calls.filter((call: any) => !closed.has(call.id));
    const at = Date.parse(entry.timestamp ?? "");
    if (!open.length) return { found: true, lastEntryAt, open: null };
    return {
      found: true,
      lastEntryAt,
      open: {
        name: open[0].name ?? null,
        startedAt: Number.isFinite(at) ? at : null,
        callIds: open.map((call: any) => call.id).filter(Boolean),
        head: assertHead(open[0]),
        tools: open.map((call: any) => ({ id: call.id ?? null, name: call.name ?? null, declaredMs: null, head: assertHead(call) })),
      },
    };
  }
  return { found: false, lastEntryAt };
}

export function readSessionSignal(file: string, { tailBytes = TAIL_BYTES, maxBytes = TAIL_MAX_BYTES }: { tailBytes?: number; maxBytes?: number } = {}) {
  if (!file) return FAILED("no-file");
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return FAILED("unreadable");
  }
  try {
    const size = fstatSync(fd).size;
    if (!size) return FAILED("empty");
    const cap = Math.max(tailBytes, 1);
    for (let window = cap; window <= Math.max(cap, maxBytes); window *= 2) {
      const start = Math.max(0, size - window);
      const result = scanChunk(readChunk(fd, start, size - start).toString("utf8"), start);
      if (result.found) return { ok: true, lastEntryAt: result.lastEntryAt, open: result.open };
      if (start === 0) break;
    }
    return FAILED("no-assistant");
  } catch (error) {
    return FAILED(String(error instanceof Error ? error.message : error));
  } finally {
    closeSync(fd);
  }
}
