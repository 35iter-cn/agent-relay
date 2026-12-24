import type { Notice } from "../../domain/notices/types.ts";
import type { RestartRecord } from "../../application/contracts/runtime.ts";
import type { SqliteDb } from "../../application/contracts/storage.ts";

export function saveNotice(db: SqliteDb, notice: Notice, sentAt: number): void {
  const rowNum = Number(String(notice.id).replace(/^ntc-/, ""));
  db.query("INSERT OR REPLACE INTO notices (id,message_id,sent_at,bot_id,code,text,prompt) VALUES (?,?,?,?,?,?,?)")
    .run(
      rowNum,
      String(notice.messageId ?? ""),
      Date.parse(String(notice.sentAt ?? "")) || sentAt,
      notice.botId ?? null,
      notice.code ?? null,
      notice.text,
      notice.prompt,
    );
}

/** The session handle reported by the harness; changes only this row, never other conversations. */

export function setAlertMute(db: SqliteDb, kind: unknown, atIso: unknown): void {
  const at = Date.parse(String(atIso ?? ""));
  if (!Number.isFinite(at)) return;
  db.query("INSERT OR REPLACE INTO alert_mutes (kind,at) VALUES (?,?)").run(String(kind), at);
}

export function setMeta(db: SqliteDb, key: unknown, value: unknown): void {
  if (value === null || value === undefined) {
    db.query("DELETE FROM meta WHERE k = ?").run(String(key));
    return;
  }
  db.query("INSERT OR REPLACE INTO meta (k,v) VALUES (?,?)").run(String(key), String(value));
}

export function saveRestartRow(db: SqliteDb, restart: RestartRecord | null | undefined): void {
  db.query("DELETE FROM restart").run();
  if (!restart) return;
  db.query("INSERT INTO restart (id,seq,status,requested_at,reason,deadline_at,waited_ms,finished_jobs,error) VALUES (1,?,?,?,?,?,?,?,?)")
    .run(
      Number(restart.seq ?? 0),
      String(restart.status ?? "pending"),
      Date.parse(String(restart.requestedAt ?? "")) || null,
      restart.reason ?? "",
      Date.parse(String(restart.deadlineAt ?? "")) || null,
      Number(restart.waitedMs ?? 0),
      Number(restart.finishedJobs ?? 0),
      restart.error ?? null,
    );
}
