import type { SqliteDb } from "../../../../infra/sqlite/types.ts";
import type { MetaStore } from "../../../application/ports/meta.ts";
import { log } from "../../../../shared/log.ts";
import { relayHopVerdict, type RelayHop } from "../../slack/model/route.ts";
import { MAX_RELAY_HOPS } from "../../../../shared/limits.ts";

const ALERT_COOLDOWN_MS = 30 * 60_000;

export function alertAllowed(
  alerts: Record<string, string> | undefined | null,
  kind: string,
  now: number,
  cooldownMs: number = ALERT_COOLDOWN_MS,
): boolean {
  const last = Date.parse(alerts?.[kind] ?? "");
  return !Number.isFinite(last) || now - last > cooldownMs;
}

export class SlackStateStore {
  constructor(
    private readonly db: SqliteDb,
    private readonly metaStore: MetaStore,
  ) {}

  threadSpeakers(thread: string): string[] {
    const rows = this.db
      .query("SELECT bot_id FROM thread_speakers WHERE thread_ts = ? ORDER BY bot_id")
      .all(thread) as Array<{ bot_id: string }>;
    return rows.map((row) => row.bot_id);
  }

  setThreadSpeakers(thread: string, ids: string[]): void {
    if (!thread) return;
    const next = [...new Set(ids.map((id) => String(id).trim()).filter(Boolean))];
    if (!next.length) return;
    this.db.query("DELETE FROM thread_speakers WHERE thread_ts = ?").run(thread);
    for (const id of next) {
      this.db
        .query("INSERT OR IGNORE INTO thread_speakers (thread_ts, bot_id) VALUES (?, ?)")
        .run(thread, id);
    }
  }

  hop(thread: string): RelayHop | null {
    const row = this.db
      .query("SELECT count, ts, ts_text, noticed FROM thread_relay_hops WHERE thread_ts = ?")
      .get(thread) as { count: number; ts: number; ts_text: string | null; noticed: number } | null;
    if (!row) return null;
    return {
      count: Number(row.count ?? 0),
      ts: row.ts_text ?? Number(row.ts),
      noticed: Boolean(row.noticed),
    };
  }

  setHop(thread: string, value: RelayHop): void {
    const ts = String(value.ts ?? "");
    const numeric = Number(ts.replace(".", ""));
    this.db
      .query(
        `INSERT INTO thread_relay_hops (thread_ts, count, ts, ts_text, noticed) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(thread_ts) DO UPDATE SET count = excluded.count, ts = excluded.ts,
           ts_text = excluded.ts_text, noticed = excluded.noticed`,
      )
      .run(
        thread,
        Number(value.count ?? 0),
        Number.isFinite(numeric) ? numeric : 0,
        ts,
        value.noticed ? 1 : 0,
      );
  }

  deleteHop(thread: string): void {
    this.db.query("DELETE FROM thread_relay_hops WHERE thread_ts = ?").run(thread);
  }

  relayHopAllowed(thread: string, ts: string): { allowed: boolean; firstBlock: boolean } {
    if (!thread || !ts) return { allowed: true, firstBlock: false };
    const held = this.hop(thread);
    const verdict = relayHopVerdict(held, { ts, max: MAX_RELAY_HOPS });
    if (verdict.next !== held) this.setHop(thread, verdict.next ?? {});
    return { allowed: verdict.allowed, firstBlock: verdict.firstBlock };
  }

  resetRelayHops(thread: string): void {
    if (!thread || !this.hop(thread)) return;
    this.deleteHop(thread);
  }

  crossHostNotices(): Record<string, number> {
    const raw = this.metaStore.get("cross_host_notices");
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  setCrossHost(value: Record<string, number>): void {
    this.metaStore.set("cross_host_notices", JSON.stringify(value));
  }

  clearCrossHostNotices(thread: string | null): void {
    if (!thread) return;
    const notices = this.crossHostNotices();
    if (!(thread in notices)) return;
    delete notices[thread];
    this.setCrossHost(notices);
  }

  alert(kind: string): string | null {
    const row = this.db.query("SELECT at FROM alert_mutes WHERE kind = ?").get(kind) as {
      at: number;
    } | null;
    return row ? new Date(Number(row.at)).toISOString() : null;
  }

  setAlert(kind: string, atIso: string): void {
    this.db
      .query(
        "INSERT INTO alert_mutes (kind, at) VALUES (?, ?) ON CONFLICT(kind) DO UPDATE SET at = excluded.at",
      )
      .run(kind, Date.parse(atIso) || Date.now());
  }

  alertOnce(kind: string, text: string): void {
    const now = Date.now();
    if (!alertAllowed({ [kind]: this.alert(kind) ?? "" }, kind, now))
      return log("info", "alert-suppressed", kind);
    this.setAlert(kind, new Date(now).toISOString());
    log("warn", "alert", kind, text);
  }
}
