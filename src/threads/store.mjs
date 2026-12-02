import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mergeMessages, newestTs } from "./model.mjs";

const SAFE = /[^A-Za-z0-9._-]/g;

export function threadStoreFile(configDir, channel, thread) {
  return join(configDir, "threads", `${String(channel ?? "").replace(SAFE, "_")}__${String(thread ?? "").replace(SAFE, "_")}.json`);
}

export function readThreadStore(file, { channel = null, thread = null } = {}) {
  const empty = { channel, thread, updatedAt: null, cursors: {}, messages: [] };
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return empty;
  }
  const messages = mergeMessages(raw?.messages);
  return {
    channel: raw?.channel ?? channel,
    thread: raw?.thread ?? thread,
    updatedAt: raw?.updatedAt ?? null,
    cursors: raw?.cursors && typeof raw.cursors === "object" ? { ...raw.cursors } : {},
    messages,
  };
}

/** Thread bodies are conversation content: keep the cache private like the state file. */
export function writeThreadStore(file, store) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const body = {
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

export function storeFetchFrom(messages) {
  return newestTs(messages);
}
