import { statSync } from "node:fs";
import { readJson, writeJsonAtomic } from "../shared/json.ts";
import { emptyState, SCHEMA_VERSION, upgradeState } from "./schema.ts";
import { loadState } from "./load.ts";

/**
 * A turn mutates state a dozen times but every one of them used to rewrite the whole
 * document synchronously. These writes are coalesced into at most one flush per window:
 * `save()` only marks the state dirty, and the window's end writes one snapshot.
 *
 * 200 ms bounds two things at once: how stale a read straight off the file can be, and
 * how much a SIGKILL can lose. Anything another process must see *now* goes through
 * `flush()` first — a command result, a delivery, a process exit. See `src/kernel/core.ts`.
 */
export const STATE_FLUSH_MS = 200;
/** Ceiling for the retry a failed flush arms; a broken disk costs one attempt per interval. */
export const STATE_RETRY_MAX_MS = 30_000;

export function createStateStore({ file, db = null, log = () => {}, flushMs = STATE_FLUSH_MS, onWrite = null }: { file: string; db?: any; log?: (...args: any[]) => void; flushMs?: number; onWrite?: ((event: any) => void) | null }) {
  // With a db, memory is a projection of the db, not of the file; a restart just projects again.
  const needsUpgrade = !db && !readJson(file, null)?.meta?.schemaVersion;
  const state = db ? upgradeState(loadState(db)) : upgradeState(readJson(file, null) ?? emptyState());

  /** Small tables are synced wholesale at flush: threadSpeak / alerts / restart / meta only ever hold single-digit to low-hundreds-of rows. */
  function syncSmallTables() {
    db.query("DELETE FROM thread_speakers").run();
    const speak = db.prepare("INSERT OR REPLACE INTO thread_speakers (thread_ts,bot_id) VALUES (?,?)");
    for (const [threadTs, bots] of Object.entries(state.threadSpeak ?? {}) as [string, any][]) for (const bot of bots ?? []) speak.run(String(threadTs), String(bot));
    db.query("DELETE FROM alert_mutes").run();
    const mute = db.prepare("INSERT OR REPLACE INTO alert_mutes (kind,at) VALUES (?,?)");
    for (const [kind, at] of Object.entries(state.alerts ?? {})) {
      const ms = Date.parse(String(at));
      if (Number.isFinite(ms)) mute.run(String(kind), ms);
    }
    const meta = db.prepare("INSERT OR REPLACE INTO meta (k,v) VALUES (?,?)");
    const boot = state.meta?.bootNotice;
    if (boot?.bootId) meta.run("boot_id", String(boot.bootId));
    if (boot?.at) meta.run("boot_at", String(boot.at));
    if (boot?.noticeId) meta.run("boot_notice_id", String(boot.noticeId));
    meta.run("notice_seq", String(Number(state.meta?.noticeSeq ?? 0)));
    meta.run("job_seq", String(Number(state.meta?.jobSeq ?? 0)));
    if (state.meta?.loopThrottleAt) meta.run("loop_throttle_at", String(state.meta.loopThrottleAt));
    else db.query("DELETE FROM meta WHERE k = 'loop_throttle_at'").run();
    if (state.meta?.crossHostNotices) meta.run("cross_host_notices", JSON.stringify(state.meta.crossHostNotices));
    else db.query("DELETE FROM meta WHERE k = 'cross_host_notices'").run();
    db.query("DELETE FROM loop_round_stamps").run();
    const stamp = db.prepare("INSERT OR IGNORE INTO loop_round_stamps (at) VALUES (?)");
    for (const value of state.meta?.loopRoundStamps ?? []) {
      const at = Date.parse(String(value ?? ""));
      if (Number.isFinite(at)) stamp.run(at);
    }
    db.query("DELETE FROM thread_relay_hops").run();
    const hop = db.prepare("INSERT OR REPLACE INTO thread_relay_hops (thread_ts,count,ts) VALUES (?,?,?)");
    for (const [threadTs, value] of Object.entries(state.meta?.threadRelayHops ?? {}) as [string, any][]) {
      if (value) hop.run(String(threadTs), Number(value.count ?? 0), Number(Date.parse(String(value.ts ?? "")) || 0));
    }
    for (const [key, entry] of Object.entries(state.convs ?? {}) as [string, any][]) {
      if (!entry) continue;
      const slack = /^slack-(\d+)-([a-z][a-z0-9-]*)$/.exec(key);
      const roundKey = /^(.+)-r(\d+)$/.exec(key);
      if (slack) {
        const threadTs = `${slack[1].slice(0, 10)}.${slack[1].slice(10)}`;
        const row = db.query("SELECT c.id, c.thread_id FROM conversations c JOIN threads t ON t.id = c.thread_id WHERE t.thread_ts = ? AND c.bot_id = ?").get(threadTs, slack[2]);
        if (row) {
          db.query(`UPDATE conversations SET harness_session_file = ?, delivery_ctx = ?, notice_id = ?, reset_reason = ?, reset_session = ?, root_message_id = ? WHERE id = ?`)
            .run(entry.harnessSessionFile ?? null, entry.deliveryCtx ? JSON.stringify(entry.deliveryCtx) : null,
              entry.noticeId ?? null, entry.resetReason ?? null, entry.resetSession ?? null, entry.messageId ?? null, row.id);
          db.query("UPDATE threads SET channel = COALESCE(?, channel), root_text = COALESCE(?, root_text), last_msg_at = COALESCE(?, last_msg_at) WHERE id = ?")
            .run(entry.channel ?? null, entry.rootText ?? null, Date.parse(String(entry.lastMsgTs ?? "")) || null, row.thread_id);
        }
      } else if (roundKey) {
        const row = db.query("SELECT id FROM loop_rounds WHERE loop_id = ? AND round = ?").get(roundKey[1], Number(roundKey[2]));
        if (row) db.query("UPDATE loop_rounds SET harness_session_file = ? WHERE id = ?").run(entry.harnessSessionFile ?? null, row.id);
      }
    }
    db.query("DELETE FROM restart").run();
    if (state.restart) {
      db.query("INSERT INTO restart (id,seq,status,requested_at,reason,deadline_at,waited_ms,finished_jobs,error) VALUES (1,?,?,?,?,?,?,?,?)")
        .run(Number(state.restart.seq ?? 0), String(state.restart.status ?? "pending"), Date.parse(String(state.restart.requestedAt ?? "")) || null,
          state.restart.reason ?? "", Date.parse(String(state.restart.deadlineAt ?? "")) || null,
          Number(state.restart.waitedMs ?? 0), Number(state.restart.finishedJobs ?? 0), state.restart.error ?? null);
    }
  }
  /** `{ saves, flushes, ms, bytes }` — read by scripts/bench-state-save.mjs, not by the relay. */
  const stats = { saves: 0, flushes: 0, ms: 0, bytes: 0 };
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let retryMs = 0;

  /** Write the pending snapshot now. A no-op when nothing changed. */
  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!dirty) return false;
    const at = performance.now();
    try {
      if (db) {
        syncSmallTables();
        dirty = false;
        retryMs = 0;
        stats.flushes += 1;
        onWrite?.({ kind: "flush", at, ms: performance.now() - at, bytes: 0 });
        return true;
      }
      writeJsonAtomic(file, state, { pretty: false });
      // The file size, not the string length: the document is mostly UTF-8 (Chinese
      // text is three bytes per character), and this is the number that reaches the disk.
      const bytes = statSync(file).size;
      dirty = false;
      retryMs = 0;
      const ms = performance.now() - at;
      stats.flushes += 1;
      stats.ms += ms;
      stats.bytes += bytes;
      onWrite?.({ kind: "flush", at, ms, bytes });
      return true;
    } catch (error) {
      // A full or read-only disk must not take the daemon down; the state stays dirty
      // and a retry is armed behind it. The retry backs off so a disk that stays broken
      // costs one attempt per interval instead of a spin.
      log("warn", "state-save", String(error instanceof Error ? error.message : error));
      retryMs = Math.min(retryMs ? retryMs * 2 : flushMs, STATE_RETRY_MAX_MS);
      arm(retryMs);
      return false;
    }
  }

  function arm(delay = flushMs) {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, delay);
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
