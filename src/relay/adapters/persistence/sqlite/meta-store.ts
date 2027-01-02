import type { SqliteDb } from "../../../../infra/sqlite/types.ts";
import type { MetaStore as MetaRepository } from "../../../application/ports/meta.ts";

export class MetaStore implements MetaRepository {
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
