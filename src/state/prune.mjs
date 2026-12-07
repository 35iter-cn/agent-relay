import { isFinished } from "../jobs/model.mjs";

export const JOB_RETENTION_MS = 30 * 86_400_000;
export const MAX_JOBS = 2000;

function heldJobIds(state) {
  const held = new Set(state.inbox ?? []);
  for (const entry of Object.values(state.convs ?? {})) {
    if (entry?.activeJob) held.add(entry.activeJob);
  }
  return held;
}

function ageOf(job) {
  const at = Date.parse(job?.updatedAt ?? "");
  return Number.isFinite(at) ? at : 0;
}

export function pruneState(state, nowMs = Date.now(), { jobRetentionMs = JOB_RETENTION_MS, maxJobs = MAX_JOBS } = {}) {
  const held = heldJobIds(state);
  const jobs = state.jobs ?? {};
  const removable = new Set();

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

  for (const [dedupeId, value] of Object.entries(state.seen ?? {})) {
    if (value !== "legacy" && !jobs[value]) state.seen[dedupeId] = "legacy";
  }

  for (const entry of Object.values(state.convs ?? {})) {
    if (entry?.activeJob && !jobs[entry.activeJob]) entry.activeJob = null;
  }

  return removable.size;
}

/**
 * SQLite 版本：三步，和 pruneState 的语义一致——先删超龄终态，再压到 2000 条，
 * 最后收「job 已删、也没有排程指着」的孤儿轮次。返回删除的 job 数。
 */
export function pruneStateDb(db, nowMs = Date.now(), { jobRetentionMs = JOB_RETENTION_MS, maxJobs = MAX_JOBS } = {}) {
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
