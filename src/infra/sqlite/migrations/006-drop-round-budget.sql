ALTER TABLE jobs DROP COLUMN budget_ms;
ALTER TABLE job_runtime DROP COLUMN budget_ms;
ALTER TABLE job_runtime DROP COLUMN budget_noticed_at;
ALTER TABLE job_runtime DROP COLUMN budget_graced_at;
ALTER TABLE job_runtime DROP COLUMN budget_ends_at;
ALTER TABLE job_runtime DROP COLUMN budget_ended_at;
