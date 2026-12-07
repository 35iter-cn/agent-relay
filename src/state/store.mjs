import { statSync } from "node:fs";
import { readJson, writeJsonAtomic } from "../shared/json.mjs";
import { emptyState, SCHEMA_VERSION, upgradeState } from "./schema.mjs";

/**
 * A turn mutates state a dozen times but every one of them used to rewrite the whole
 * document synchronously. These writes are coalesced into at most one flush per window:
 * `save()` only marks the state dirty, and the window's end writes one snapshot.
 *
 * 200 ms bounds two things at once: how stale a read straight off the file can be, and
 * how much a SIGKILL can lose. Anything another process must see *now* goes through
 * `flush()` first — a command result, a delivery, a process exit. See `src/runtime/core.mjs`.
 */
export const STATE_FLUSH_MS = 200;

export function createStateStore({ file, log = () => {}, flushMs = STATE_FLUSH_MS, onWrite = null }) {
  const loaded = readJson(file, null);
  const needsUpgrade = !loaded?.meta?.schemaVersion;
  const state = upgradeState(loaded ?? emptyState());
  /** `{ saves, flushes, ms, bytes }` — read by scripts/bench-state-save.mjs, not by the relay. */
  const stats = { saves: 0, flushes: 0, ms: 0, bytes: 0 };
  let dirty = false;
  let timer = null;

  /** Write the pending snapshot now. A no-op when nothing changed. */
  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!dirty) return false;
    const at = performance.now();
    try {
      writeJsonAtomic(file, state, { pretty: false });
      // The file size, not the string length: the document is mostly UTF-8 (Chinese
      // text is three bytes per character), and this is the number that reaches the disk.
      const bytes = statSync(file).size;
      dirty = false;
      const ms = performance.now() - at;
      stats.flushes += 1;
      stats.ms += ms;
      stats.bytes += bytes;
      onWrite?.({ kind: "flush", at, ms, bytes });
      return true;
    } catch (error) {
      // A full or read-only disk must not take the daemon down; the state stays dirty
      // and the next save (or boundary) tries again.
      log("warn", "state-save", String(error?.message ?? error));
      return false;
    }
  }

  function arm() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, flushMs);
    timer.unref?.();
  }

  /** Mark the state dirty; the window's end owns the write. */
  function save() {
    stats.saves += 1;
    onWrite?.({ kind: "save", at: performance.now() });
    dirty = true;
    arm();
  }

  if (needsUpgrade) {
    save();
    flush();
  }
  return { state, save, flush, isDirty: () => dirty, stats, file, schemaVersion: SCHEMA_VERSION };
}
