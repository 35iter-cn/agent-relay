-- job_runtime slimming (P-8): cutoff/last_activity were dual-written onto jobs since 005 — backfill the
-- jobs side from any runtime-only gaps, then retire the runtime copies. The two stall durations had no
-- reader beyond one detection-time log line, so they go too; nothing is recomputed from them anywhere.
UPDATE jobs SET cutoff_at = (SELECT r.cutoff_at FROM job_runtime r WHERE r.job_id = jobs.id)
 WHERE jobs.cutoff_at IS NULL AND (SELECT r.cutoff_at FROM job_runtime r WHERE r.job_id = jobs.id) IS NOT NULL;
UPDATE jobs SET cutoff_basis = (SELECT r.cutoff_basis FROM job_runtime r WHERE r.job_id = jobs.id)
 WHERE jobs.cutoff_basis IS NULL AND (SELECT r.cutoff_basis FROM job_runtime r WHERE r.job_id = jobs.id) IS NOT NULL;
UPDATE jobs SET last_activity_at = (SELECT r.last_activity_at FROM job_runtime r WHERE r.job_id = jobs.id)
 WHERE jobs.last_activity_at IS NULL AND (SELECT r.last_activity_at FROM job_runtime r WHERE r.job_id = jobs.id) IS NOT NULL;

ALTER TABLE job_runtime DROP COLUMN cutoff_at;
ALTER TABLE job_runtime DROP COLUMN cutoff_basis;
ALTER TABLE job_runtime DROP COLUMN last_activity_at;
ALTER TABLE job_runtime DROP COLUMN stall_silence_ms;
ALTER TABLE job_runtime DROP COLUMN stall_running_ms;