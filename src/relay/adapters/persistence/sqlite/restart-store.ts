import type { SqliteDb } from "../../../../infra/sqlite/types.ts";
import type { RestartRecord, RestartRepository } from "../../../application/ports/runtime.ts";

function num(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export class RestartStore implements RestartRepository {
  constructor(private readonly db: SqliteDb) {}

  get(): RestartRecord | null {
    const row = this.db.query("SELECT * FROM restart WHERE id = 1").get();
    if (!row) return null;
    return {
      seq: Number(row.seq ?? 0),
      status: String(row.status ?? "pending"),
      requestedAt: Number(row.requested_at ?? 0),
      reason: String(row.reason ?? ""),
      waitMs: Number(row.wait_ms ?? 0),
      deadlineAt: num(row.deadline_at),
      startedAt: num(row.started_at),
      completedAt: num(row.completed_at),
      waitedMs: Number(row.waited_ms ?? 0),
      finishedJobs: Number(row.finished_jobs ?? 0),
      error: row.error == null ? null : String(row.error),
      by: String(row.by ?? ""),
      cancelledAt: num(row.cancelled_at),
      cancelledBy: row.cancelled_by == null ? null : String(row.cancelled_by),
    };
  }

  save(record: RestartRecord): void {
    this.db
      .query(
        `INSERT INTO restart (
          id, seq, status, requested_at, reason, deadline_at, waited_ms, finished_jobs, error,
          by, wait_ms, started_at, completed_at, cancelled_at, cancelled_by
        ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          seq = excluded.seq, status = excluded.status, requested_at = excluded.requested_at,
          reason = excluded.reason, deadline_at = excluded.deadline_at,
          waited_ms = excluded.waited_ms, finished_jobs = excluded.finished_jobs,
          error = excluded.error, by = excluded.by, wait_ms = excluded.wait_ms,
          started_at = excluded.started_at, completed_at = excluded.completed_at,
          cancelled_at = excluded.cancelled_at, cancelled_by = excluded.cancelled_by`,
      )
      .run(
        record.seq,
        record.status,
        record.requestedAt,
        record.reason,
        record.deadlineAt,
        record.waitedMs,
        record.finishedJobs,
        record.error,
        record.by,
        record.waitMs,
        record.startedAt,
        record.completedAt,
        record.cancelledAt,
        record.cancelledBy,
      );
  }
}
