import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RawMessage, ThreadMessage } from "../../domain/threads/model.ts";
import { mergeMessages } from "../../domain/threads/model.ts";

export interface ThreadStoreFile {
  channel?: string | null;
  thread?: string | null;
  updatedAt?: string | null;
  cursors?: Record<string, string>;
  messages?: RawMessage[];
}

export interface ThreadStore {
  channel: string | null;
  thread: string | null;
  updatedAt: string | null;
  cursors: Record<string, string>;
  messages: ThreadMessage[];
}

const SAFE = /[^A-Za-z0-9._-]/g;

export function threadStoreFile(configDir: string, channel: unknown, thread: unknown): string {
  return join(
    configDir,
    "threads",
    `${String(channel ?? "").replace(SAFE, "_")}__${String(thread ?? "").replace(SAFE, "_")}.json`,
  );
}

export function readThreadStore(
  file: string,
  { channel = null, thread = null }: { channel?: string | null; thread?: string | null } = {},
): ThreadStore {
  const empty: ThreadStore = { channel, thread, updatedAt: null, cursors: {}, messages: [] };
  let raw: ThreadStoreFile | null;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return empty;
  }
  const messages = mergeMessages(raw?.messages ?? []);
  return {
    channel: raw?.channel ?? channel,
    thread: raw?.thread ?? thread,
    updatedAt: raw?.updatedAt ?? null,
    cursors: raw?.cursors && typeof raw.cursors === "object" ? { ...raw.cursors } : {},
    messages,
  };
}

/** Thread bodies are conversation content: keep the cache private like the state file. */
export function writeThreadStore(file: string, store: ThreadStore): ThreadStore {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const body: ThreadStore = {
    channel: store.channel ?? null,
    thread: store.thread ?? null,
    updatedAt: store.updatedAt ?? new Date().toISOString(),
    cursors: store.cursors ?? {},
    messages: store.messages ?? [],
  };
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch {}
  return body;
}
