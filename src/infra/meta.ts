import type { SqliteDb } from "./sqlite/types.ts";

export class MetaStore {
  constructor(private readonly db: SqliteDb) {}

  get(key: string): string | null {
    const row = this.db.query("SELECT v FROM meta WHERE k = ?").get(key) as { v: string } | null;
    return row?.v ?? null;
  }

  set(key: string, value: string): void {
    this.db
      .query("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
      .run(key, value);
  }

  delete(key: string): void {
    this.db.query("DELETE FROM meta WHERE k = ?").run(key);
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

  threadSpeak(threadTs: string): string[] | null {
    const rows = this.db
      .query("SELECT bot_id FROM thread_speakers WHERE thread_ts = ? ORDER BY bot_id")
      .all(threadTs) as Array<{ bot_id: string }>;
    return rows.length ? rows.map((row) => row.bot_id) : null;
  }

  setThreadSpeak(threadTs: string, botIds: string[]): void {
    this.db.query("DELETE FROM thread_speakers WHERE thread_ts = ?").run(threadTs);
    for (const botId of botIds) {
      this.db
        .query("INSERT OR IGNORE INTO thread_speakers (thread_ts, bot_id) VALUES (?, ?)")
        .run(threadTs, botId);
    }
  }

  hop(threadTs: string): { count: number; ts: string | number; noticed: boolean } | null {
    const row = this.db
      .query("SELECT count, ts, ts_text, noticed FROM thread_relay_hops WHERE thread_ts = ?")
      .get(threadTs) as {
      count: number;
      ts: number;
      ts_text: string | null;
      noticed: number;
    } | null;
    if (!row) return null;
    return {
      count: Number(row.count ?? 0),
      ts: row.ts_text ?? Number(row.ts),
      noticed: Boolean(row.noticed),
    };
  }

  setHop(
    threadTs: string,
    value: { count?: number; ts?: string | number; noticed?: boolean },
  ): void {
    const ts = String(value.ts ?? "");
    const numeric = Number(ts.replace(".", ""));
    this.db
      .query(
        `INSERT INTO thread_relay_hops (thread_ts, count, ts, ts_text, noticed) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(thread_ts) DO UPDATE SET count = excluded.count, ts = excluded.ts,
           ts_text = excluded.ts_text, noticed = excluded.noticed`,
      )
      .run(
        threadTs,
        Number(value.count ?? 0),
        Number.isFinite(numeric) ? numeric : 0,
        ts,
        value.noticed ? 1 : 0,
      );
  }

  deleteHop(threadTs: string): void {
    this.db.query("DELETE FROM thread_relay_hops WHERE thread_ts = ?").run(threadTs);
  }

  crossHost(): Record<string, number> {
    const raw = this.get("cross_host_notices");
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  setCrossHost(value: Record<string, number>): void {
    this.set("cross_host_notices", JSON.stringify(value));
  }

  bootNotice(): { bootId: string | null; at: string | null; noticeId: string | null } {
    return {
      bootId: this.get("boot_id"),
      at: this.get("boot_at"),
      noticeId: this.get("boot_notice_id"),
    };
  }

  setBootNotice(
    value: { bootId: string | null; at: string | null; noticeId: string | null } | null,
  ): void {
    if (!value) {
      this.delete("boot_id");
      this.delete("boot_at");
      this.delete("boot_notice_id");
      return;
    }
    if (value.bootId != null) this.set("boot_id", value.bootId);
    if (value.at != null) this.set("boot_at", value.at);
    if (value.noticeId != null) this.set("boot_notice_id", value.noticeId);
  }
}
