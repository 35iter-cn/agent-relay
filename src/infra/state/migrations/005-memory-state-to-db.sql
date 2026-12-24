-- SQLite becomes the only source of truth: fields that lived only in the in-memory state
-- object get columns, the four read-only tables get their write paths, and synthetic rounds
-- without a conversation or loop round are allowed to exist under their own key.

PRAGMA defer_foreign_keys = ON;

CREATE TABLE jobs_new (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id       INTEGER REFERENCES conversations(id),
  kind                  TEXT    NOT NULL CHECK (kind IN ('conversation','scheduled','loop','wake')),
  status                TEXT    NOT NULL CHECK (status IN ('scheduled','queued','running','retrying','answered','done','failed','cancelled','interrupted')),
  target_loop_round_id  INTEGER REFERENCES loop_rounds(id),
  chain                 INTEGER NOT NULL DEFAULT 0,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  due_at                INTEGER,
  expires_at            INTEGER,
  late_ms               INTEGER,
  elapsed_ms            INTEGER,
  channel               TEXT,
  thread                TEXT,
  reply_to              TEXT,
  message_id            TEXT,
  author_id             TEXT,
  author_username       TEXT,
  author_type           TEXT,
  author_bot_id         TEXT,
  mentioned             TEXT,
  dedupe_id             TEXT    NOT NULL,
  name                  TEXT,
  bot_id                TEXT,
  text                  TEXT    NOT NULL,
  root_text             TEXT    NOT NULL,
  answer                TEXT,
  loop_output           TEXT,
  loop_round_status     TEXT,
  noop                  INTEGER NOT NULL DEFAULT 0,
  ephemeral             INTEGER NOT NULL DEFAULT 0,
  auto                  TEXT,
  notice_id             INTEGER,
  notice_sent           INTEGER NOT NULL DEFAULT 0,
  attempts              INTEGER NOT NULL DEFAULT 1,
  delivery_attempts     INTEGER NOT NULL DEFAULT 0,
  empty_retry_at        INTEGER,
  retry_at              INTEGER,
  delivery_error        TEXT,
  delivery_retry_at     INTEGER,
  wait_for              TEXT,
  wait_logged_at        INTEGER,
  delivery_failed_at    INTEGER,
  error_code            TEXT,
  error_text            TEXT,
  ask_declines          INTEGER NOT NULL DEFAULT 0,
  ask_declined_at       INTEGER,
  key                   TEXT,
  raw                   TEXT,
  cutoff_at             INTEGER,
  cutoff_basis          TEXT,
  auto_terminated       TEXT,
  stall_cancelled       INTEGER NOT NULL DEFAULT 0,
  merged_into           TEXT,
  turn_started_at       INTEGER,
  channel_post          TEXT,
  last_activity_at      INTEGER,
  budget_ms             INTEGER,
  prompt_file           TEXT,
  bound_key             TEXT,
  session               TEXT,
  run_started_at        INTEGER
) STRICT;

INSERT INTO jobs_new (
  id, conversation_id, kind, status, target_loop_round_id, chain, created_at, updated_at, due_at,
  expires_at, late_ms, elapsed_ms, channel, thread, reply_to, message_id, author_id, author_username,
  author_type, author_bot_id, mentioned, dedupe_id, name, bot_id, text, root_text, answer, loop_output,
  loop_round_status, noop, ephemeral, auto, notice_id, notice_sent, attempts, delivery_attempts,
  empty_retry_at, retry_at, delivery_error, delivery_retry_at, wait_for, wait_logged_at,
  delivery_failed_at, error_code, error_text, ask_declines, ask_declined_at, key
)
SELECT
  id, conversation_id, kind, status, target_loop_round_id, chain, created_at, updated_at, due_at,
  expires_at, late_ms, elapsed_ms, channel, thread, reply_to, message_id, author_id, author_username,
  author_type, author_bot_id, mentioned, dedupe_id, name, bot_id, text, root_text, answer, loop_output,
  loop_round_status, noop, ephemeral, auto, notice_id, notice_sent, attempts, delivery_attempts,
  empty_retry_at, retry_at, delivery_error, delivery_retry_at, wait_for, wait_logged_at,
  delivery_failed_at, error_code, error_text, ask_declines, ask_declined_at,
  COALESCE(
    (SELECT 'slack-' || replace(t.thread_ts, '.', '') || '-' || c.bot_id
       FROM conversations c JOIN threads t ON t.id = c.thread_id WHERE c.id = jobs.conversation_id),
    (SELECT r.loop_id || '-r' || r.round
       FROM loop_rounds r WHERE r.id = jobs.target_loop_round_id),
    (SELECT r.loop_id || '-r' || r.round
       FROM loop_rounds r WHERE r.job_id = jobs.id),
    'job-' || id
  )
FROM jobs;

DROP TABLE jobs;
ALTER TABLE jobs_new RENAME TO jobs;

CREATE UNIQUE INDEX idx_jobs_one_running ON jobs(conversation_id) WHERE status IN ('running','retrying','answered');
CREATE UNIQUE INDEX idx_jobs_one_target ON jobs(target_loop_round_id) WHERE status = 'running' AND target_loop_round_id IS NOT NULL;
CREATE INDEX idx_jobs_status     ON jobs(status);
CREATE INDEX idx_jobs_conv_status ON jobs(conversation_id, status);
CREATE INDEX idx_jobs_created    ON jobs(created_at);
CREATE INDEX idx_jobs_due        ON jobs(due_at) WHERE due_at IS NOT NULL;
CREATE INDEX idx_jobs_target_round ON jobs(target_loop_round_id) WHERE target_loop_round_id IS NOT NULL;
CREATE UNIQUE INDEX idx_jobs_dedupe ON jobs(dedupe_id);
CREATE UNIQUE INDEX idx_jobs_name   ON jobs(name) WHERE name IS NOT NULL;
CREATE INDEX idx_jobs_key       ON jobs(key);

ALTER TABLE conversations ADD COLUMN harness_session_file TEXT;
ALTER TABLE conversations ADD COLUMN delivery_ctx TEXT;
ALTER TABLE conversations ADD COLUMN notice_id TEXT;
ALTER TABLE conversations ADD COLUMN reset_reason TEXT;
ALTER TABLE conversations ADD COLUMN reset_session TEXT;
ALTER TABLE conversations ADD COLUMN root_message_id TEXT;
ALTER TABLE conversations ADD COLUMN session TEXT;

ALTER TABLE loops ADD COLUMN last_message_id TEXT;
ALTER TABLE loop_rounds ADD COLUMN harness_session_file TEXT;

ALTER TABLE job_runtime ADD COLUMN parked_round_minutes INTEGER;
ALTER TABLE job_runtime ADD COLUMN cutoff_at INTEGER;
ALTER TABLE job_runtime ADD COLUMN cutoff_basis TEXT;
ALTER TABLE job_runtime ADD COLUMN budget_ms INTEGER;
ALTER TABLE job_runtime ADD COLUMN last_activity_at INTEGER;
ALTER TABLE job_runtime ADD COLUMN activity_at INTEGER;

ALTER TABLE restart ADD COLUMN by TEXT;
ALTER TABLE restart ADD COLUMN wait_ms INTEGER;
ALTER TABLE restart ADD COLUMN started_at INTEGER;
ALTER TABLE restart ADD COLUMN completed_at INTEGER;
ALTER TABLE restart ADD COLUMN cancelled_at INTEGER;
ALTER TABLE restart ADD COLUMN cancelled_by TEXT;

ALTER TABLE thread_relay_hops ADD COLUMN ts_text TEXT;
ALTER TABLE thread_relay_hops ADD COLUMN noticed INTEGER NOT NULL DEFAULT 0;

ALTER TABLE job_parts ADD COLUMN located INTEGER NOT NULL DEFAULT 0;
ALTER TABLE job_parts ADD COLUMN uncertain_since INTEGER;
ALTER TABLE job_parts ADD COLUMN kind TEXT;

ALTER TABLE job_attachments ADD COLUMN mime TEXT;

ALTER TABLE job_receipts ADD COLUMN name TEXT;
ALTER TABLE job_receipts ADD COLUMN bot_id TEXT;
