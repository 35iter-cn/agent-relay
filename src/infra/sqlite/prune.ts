import type { SqliteDb } from "../../application/contracts/storage.ts";

export const JOB_RETENTION_MS = 30 * 86_400_000;
export const MAX_JOBS = 2000;

/**
 * Three steps: delete terminal jobs past retention, trim down to 2000, then reap orphan
 * rounds whose job is gone and no schedule points at them. Returns the deleted job count.
 */
export function pruneStateDb(
  db: SqliteDb,
  nowMs: number = Date.now(),
  {
    jobRetentionMs = JOB_RETENTION_MS,
    maxJobs = MAX_JOBS,
  }: { jobRetentionMs?: number; maxJobs?: number } = {},
): number {
  const cutoff = nowMs - jobRetentionMs;
  const terminal = `('done','failed','cancelled','interrupted')`;
  const expired = db
    .query(`DELETE FROM jobs WHERE status IN ${terminal} AND updated_at < ? AND id NOT IN (
              SELECT j.id FROM jobs j JOIN loop_rounds r ON r.id = j.target_loop_round_id
               WHERE j.status NOT IN ${terminal})`)
    .run(cutoff).changes;
  const overflow = db
    .query(`DELETE FROM jobs WHERE status IN ${terminal}
             AND id NOT IN (SELECT id FROM jobs ORDER BY updated_at DESC LIMIT ?)`)
    .run(maxJobs).changes;
  db.query(`DELETE FROM loop_rounds WHERE job_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM jobs WHERE target_loop_round_id = loop_rounds.id)`).run();
  return expired + overflow;
}
