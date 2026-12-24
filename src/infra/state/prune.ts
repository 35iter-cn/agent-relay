import type { Job } from "../../ports/job.ts";
import { isFinished } from "../../domain/jobs/model.ts";

export const JOB_RETENTION_MS = 30 * 86_400_000;
export const MAX_JOBS = 2000;

function heldJobIds(state: any): Set<string> {
  const held = new Set<string>(state.inbox ?? []);
  for (const entry of Object.values(state.convs ?? {}) as any[]) {
    if (entry?.activeJob) held.add(entry.activeJob);
  }
  return held;
}

function ageOf(job: any): number {
  const at = Date.parse(job?.updatedAt ?? "");
  return Number.isFinite(at) ? at : 0;
}

export function pruneState(state: any, nowMs: number = Date.now(), { jobRetentionMs = JOB_RETENTION_MS, maxJobs = MAX_JOBS }: { jobRetentionMs?: number; maxJobs?: number } = {}): number {
  const held = heldJobIds(state);
  const jobs = (state.jobs ?? {}) as Record<string, Job>;
  const removable = new Set<string>();

  for (const [id, job] of Object.entries(jobs)) {
    if (!job || held.has(id) || !isFinished(job)) continue;
    if (nowMs - ageOf(job) > jobRetentionMs) removable.add(id);
  }

  const survivors = Object.keys(jobs).filter((id) => !removable.has(id));
  if (survivors.length > maxJobs) {
    const overflow = survivors
      .filter((id) => !held.has(id) && isFinished(jobs[id]))
      .sort((a, b) => ageOf(jobs[a]) - ageOf(jobs[b]))
      .slice(0, survivors.length - maxJobs);
    for (const id of overflow) removable.add(id);
  }

  for (const id of removable) delete jobs[id];

  for (const [dedupeId, value] of Object.entries(state.seen ?? {}) as [string, any][]) {
    if (value !== "legacy" && !jobs[value]) state.seen[dedupeId] = "legacy";
  }

  for (const entry of Object.values(state.convs ?? {}) as any[]) {
    if (entry?.activeJob && !jobs[entry.activeJob]) entry.activeJob = null;
  }

  return removable.size;
}

/**
 * SQLite version: three steps, same semantics as pruneState — delete terminal jobs past
 * retention, trim down to 2000, then reap orphan rounds whose job is gone and no schedule points at them. Returns the deleted job count.
 */
export function pruneStateDb(db: any, nowMs: number = Date.now(), { jobRetentionMs = JOB_RETENTION_MS, maxJobs = MAX_JOBS }: { jobRetentionMs?: number; maxJobs?: number } = {}): number {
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
