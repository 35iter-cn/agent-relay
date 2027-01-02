-- DDD refactor: one hard-cutover schema. Old Job monolith is decomposed into
-- turns, deliveries, schedules and loop rounds. Legacy tables are migrated best-effort
-- and then dropped; downgrades are not supported.

PRAGMA defer_foreign_keys = ON;

ALTER TABLE loop_rounds RENAME TO legacy_loop_rounds;
ALTER TABLE jobs RENAME TO legacy_jobs;
ALTER TABLE job_runtime RENAME TO legacy_job_runtime;
ALTER TABLE job_parts RENAME TO legacy_job_parts;
ALTER TABLE job_steers RENAME TO legacy_job_steers;
ALTER TABLE job_attachments RENAME TO legacy_job_attachments;
ALTER TABLE round_history RENAME TO legacy_round_history;
ALTER TABLE conversations RENAME TO legacy_conversations;
DROP TABLE job_receipts;
DROP TABLE loop_round_stamps;

ALTER TABLE threads ADD COLUMN root_message_id TEXT;
ALTER TABLE notices ADD COLUMN channel TEXT;

CREATE TABLE conversations (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id        INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  bot_id           TEXT    NOT NULL,
  agent_session_id TEXT,
  active_turn_id   TEXT,
  reset_pending    INTEGER NOT NULL DEFAULT 0,
  reset_reason     TEXT,
  soul_id          INTEGER REFERENCES souls(id),
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  UNIQUE (thread_id, bot_id)
) STRICT;

CREATE TABLE turns (
  id                    TEXT PRIMARY KEY,
  conversation_id       INTEGER REFERENCES conversations(id) ON DELETE SET NULL,
  loop_id               TEXT,
  loop_round_id         INTEGER,
  origin                TEXT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('queued','running','answered','retrying','done','failed','cancelled','interrupted')),
  prompt_text           TEXT NOT NULL DEFAULT '',
  prompt_file           TEXT,
  prompt_name           TEXT,
  name                  TEXT,
  dedupe_id             TEXT,
  bot_id                TEXT,
  channel               TEXT,
  thread                TEXT,
  reply_to              TEXT,
  message_id            TEXT,
  root_text             TEXT NOT NULL DEFAULT '',
  bound_key             TEXT,
  channel_post          TEXT,
  author_id             TEXT,
  author_bot_id         TEXT,
  author_username       TEXT,
  author_type           TEXT,
  mentioned             TEXT NOT NULL DEFAULT '[]',
  attachments           TEXT NOT NULL DEFAULT '[]',
  notice_id             INTEGER,
  notice_sent           INTEGER NOT NULL DEFAULT 0,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  due_at                INTEGER,
  expires_at            INTEGER,
  late_ms               INTEGER,
  elapsed_ms            INTEGER,
  attempts              INTEGER NOT NULL DEFAULT 1,
  retry_at              INTEGER,
  empty_retry_at        INTEGER,
  wait_for              TEXT,
  wait_logged_at        INTEGER,
  error_code            TEXT,
  error_text            TEXT,
  result_text           TEXT,
  raw                   TEXT,
  noop                  INTEGER NOT NULL DEFAULT 0,
  auto                  TEXT,
  merged_into           TEXT,
  retried_by            TEXT,
  chain                 INTEGER NOT NULL DEFAULT 0,
  agent_session_id      TEXT,
  instance_id           TEXT,
  lease_pid             INTEGER,
  lease_start_ticks     TEXT,
  lease_pool_id         TEXT,
  lease_session_id      TEXT,
  lease_started_at      INTEGER,
  started_at            INTEGER,
  turn_started_at       INTEGER,
  turn_waiting_at       INTEGER,
  waiting_first_frame   INTEGER NOT NULL DEFAULT 0,
  activity_open         TEXT,
  activity_at           INTEGER,
  last_activity_at      INTEGER,
  stall_notified_at     INTEGER,
  stall_silence_ms      INTEGER,
  stall_reason          TEXT,
  stall_tool            TEXT,
  stall_running_ms      INTEGER,
  stall_cancelled       INTEGER NOT NULL DEFAULT 0,
  ask_declines          INTEGER NOT NULL DEFAULT 0,
  ask_declined_at       INTEGER,
  ask_restart           INTEGER NOT NULL DEFAULT 0,
  loop_notice_at        INTEGER,
  loop_notice_count     INTEGER NOT NULL DEFAULT 0,
  loop_parked_at        INTEGER,
  parked_round_minutes  INTEGER,
  cutoff_at             INTEGER,
  cutoff_basis          TEXT,
  auto_terminated       TEXT
) STRICT;

CREATE TABLE loop_rounds (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  loop_id          TEXT    NOT NULL REFERENCES loops(id) ON DELETE CASCADE,
  round            INTEGER NOT NULL,
  turn_id          TEXT,
  status           TEXT    NOT NULL DEFAULT 'running',
  outcome          TEXT,
  trigger          TEXT,
  late_ms          INTEGER,
  error            TEXT,
  channel          TEXT,
  thread_ts        TEXT,
  message_id       TEXT,
  root_message_id  TEXT,
  last_line        TEXT,
  started_at       INTEGER NOT NULL,
  finished_at      INTEGER,
  UNIQUE (loop_id, round)
) STRICT;

CREATE TABLE schedules (
  id                      TEXT PRIMARY KEY,
  name                    TEXT NOT NULL UNIQUE,
  kind                    TEXT NOT NULL CHECK (kind IN ('schedule','wake')),
  prompt_text             TEXT NOT NULL DEFAULT '',
  prompt_file             TEXT,
  due_at                  INTEGER,
  expires_at              INTEGER,
  join_current            INTEGER NOT NULL DEFAULT 0,
  late_ms                 INTEGER,
  wait_logged_at          INTEGER,
  status                  TEXT NOT NULL CHECK (status IN ('scheduled','firing','fired','merged','cancelled','failed')),
  target_conversation_id  INTEGER,
  target_loop_round_id    INTEGER,
  channel                 TEXT,
  thread                  TEXT,
  reply_to                TEXT,
  bot_id                  TEXT,
  origin_turn_id          TEXT,
  origin_depth            INTEGER NOT NULL DEFAULT 0,
  fired_turn_id           TEXT,
  error_code              TEXT,
  created_at              INTEGER NOT NULL,
  updated_at              INTEGER NOT NULL
) STRICT;

CREATE TABLE deliveries (
  id          TEXT PRIMARY KEY,
  turn_id     TEXT NOT NULL UNIQUE REFERENCES turns(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('reply','notice')),
  channel     TEXT,
  thread      TEXT,
  reply_to    TEXT,
  bot_id      TEXT,
  group_name  TEXT,
  title       TEXT,
  content     TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('pending','retrying','delivered','failed','quiet')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  failed_at   INTEGER,
  error       TEXT,
  retry_at    INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE delivery_parts (
  delivery_id    TEXT    NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  seq            INTEGER NOT NULL,
  message_id     TEXT,
  hash           TEXT,
  sent_at        INTEGER,
  located        INTEGER NOT NULL DEFAULT 0,
  kind           TEXT,
  uncertain_since INTEGER,
  PRIMARY KEY (delivery_id, seq)
) STRICT;

CREATE TABLE turn_steers (
  turn_id     TEXT    NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  ts          TEXT,
  message_id  TEXT,
  at          INTEGER,
  text        TEXT NOT NULL,
  chars       INTEGER,
  disposition TEXT,
  consumed    INTEGER NOT NULL DEFAULT 0,
  kind        TEXT,
  PRIMARY KEY (turn_id, seq)
) STRICT;

INSERT INTO conversations (
  id, thread_id, bot_id, agent_session_id, active_turn_id, reset_pending, reset_reason,
  soul_id, created_at, updated_at
)
SELECT
  c.id,
  c.thread_id,
  c.bot_id,
  (SELECT j.agent_session_id FROM legacy_jobs j WHERE j.conversation_id = c.id AND j.agent_session_id IS NOT NULL ORDER BY j.updated_at DESC LIMIT 1),
  NULL,
  c.reset_pending,
  c.reset_reason,
  c.soul_id,
  c.created_at,
  COALESCE((SELECT MAX(j.updated_at) FROM legacy_jobs j WHERE j.conversation_id = c.id), c.created_at)
FROM legacy_conversations c;

UPDATE threads
SET root_message_id = (
  SELECT c.root_message_id FROM legacy_conversations c WHERE c.thread_id = threads.id AND c.root_message_id IS NOT NULL LIMIT 1
)
WHERE root_message_id IS NULL;

INSERT INTO schedules (
  id, name, kind, prompt_text, prompt_file, due_at, expires_at, join_current, late_ms,
  wait_logged_at, status, target_conversation_id, target_loop_round_id, channel, thread,
  reply_to, bot_id, origin_turn_id, origin_depth, fired_turn_id, error_code, created_at, updated_at
)
SELECT
  'schedule-' || j.id,
  COALESCE(NULLIF(j.name, ''), 'schedule-' || j.id),
  CASE WHEN j.kind = 'wake' THEN 'wake' ELSE 'schedule' END,
  j.text,
  j.prompt_file,
  j.due_at,
  j.expires_at,
  CASE WHEN j.kind = 'wake' THEN 1 ELSE 0 END,
  j.late_ms,
  j.wait_logged_at,
  'scheduled',
  j.conversation_id,
  j.target_loop_round_id,
  j.channel,
  j.thread,
  j.reply_to,
  j.bot_id,
  NULL,
  j.chain,
  NULL,
  NULL,
  j.created_at,
  j.updated_at
FROM legacy_jobs j
WHERE j.kind IN ('scheduled','wake') AND j.status = 'scheduled';

INSERT INTO turns (
  id, conversation_id, loop_id, loop_round_id, origin, status, prompt_text, prompt_file,
  prompt_name, name, dedupe_id, bot_id, channel, thread, reply_to, message_id, root_text,
  bound_key, channel_post, author_id, author_bot_id, author_username, author_type, mentioned,
  attachments, notice_id, notice_sent, created_at, updated_at, due_at, expires_at, late_ms,
  elapsed_ms, attempts, retry_at, empty_retry_at, wait_for, wait_logged_at, error_code,
  error_text, result_text, raw, noop, auto, merged_into, chain, agent_session_id, instance_id, lease_pid,
  lease_start_ticks, lease_pool_id, lease_session_id, lease_started_at, started_at,
  turn_started_at, turn_waiting_at, waiting_first_frame, activity_open, activity_at,
  last_activity_at, stall_notified_at, stall_reason, stall_tool, stall_cancelled,
  ask_declines, ask_declined_at, ask_restart, loop_notice_at, loop_notice_count,
  loop_parked_at, parked_round_minutes, cutoff_at, cutoff_basis, auto_terminated
)
SELECT
  'turn-' || j.id,
  j.conversation_id,
  (SELECT r.loop_id FROM legacy_loop_rounds r WHERE r.job_id = j.id LIMIT 1),
  (SELECT r.id FROM legacy_loop_rounds r WHERE r.job_id = j.id LIMIT 1),
  CASE
    WHEN j.kind = 'loop' THEN 'loop'
    WHEN j.kind = 'scheduled' THEN 'schedule'
    WHEN j.kind = 'wake' THEN 'wake'
    WHEN j.ephemeral = 1 THEN 'auto_wake'
    WHEN j.auto = 'stall-restart' THEN 'stall_restart'
    WHEN j.auto = 'steer-resend' THEN 'steer_resend'
    WHEN j.auto = 'boot-resume' THEN 'boot_resume'
    ELSE 'human'
  END,
  j.status,
  j.text,
  j.prompt_file,
  j.name,
  j.name,
  j.dedupe_id,
  j.bot_id,
  j.channel,
  j.thread,
  j.reply_to,
  j.message_id,
  j.root_text,
  j.bound_key,
  j.channel_post,
  j.author_id,
  j.author_bot_id,
  j.author_username,
  j.author_type,
  COALESCE(NULLIF(j.mentioned, ''), '[]'),
  COALESCE(
    (SELECT json_group_array(json_object('path', a.path, 'name', a.name, 'mime', a.mime, 'kind', a.kind))
       FROM legacy_job_attachments a WHERE a.job_id = j.id),
    '[]'
  ),
  j.notice_id,
  j.notice_sent,
  j.created_at,
  j.updated_at,
  j.due_at,
  j.expires_at,
  j.late_ms,
  j.elapsed_ms,
  j.attempts,
  j.retry_at,
  j.empty_retry_at,
  j.wait_for,
  j.wait_logged_at,
  j.error_code,
  j.error_text,
  COALESCE(j.loop_output, j.answer),
  j.raw,
  j.noop,
  j.auto,
  j.merged_into,
  j.chain,
  j.agent_session_id,
  r.instance_id,
  r.pid,
  r.pid_start_ticks,
  r.pool_id,
  r.pool_session_id,
  COALESCE(r.started_at, j.run_started_at),
  j.run_started_at,
  j.turn_started_at,
  r.turn_waiting_at,
  COALESCE(r.waiting_first_frame, 0),
  r.activity_open,
  r.activity_at,
  j.last_activity_at,
  r.stall_at,
  r.stall_reason,
  r.stall_tool,
  j.stall_cancelled,
  j.ask_declines,
  j.ask_declined_at,
  COALESCE(r.ask_restart, 0),
  r.loop_notice_at,
  COALESCE(r.loop_notice_count, 0),
  r.loop_parked_at,
  r.parked_round_minutes,
  j.cutoff_at,
  j.cutoff_basis,
  j.auto_terminated
FROM legacy_jobs j
LEFT JOIN legacy_job_runtime r ON r.job_id = j.id
WHERE NOT (j.kind IN ('scheduled','wake') AND j.status = 'scheduled');

INSERT INTO deliveries (
  id, turn_id, target_kind, channel, thread, reply_to, bot_id, group_name, title,
  content, state, attempts, failed_at, error, retry_at, created_at, updated_at
)
SELECT
  'delivery-' || j.id,
  'turn-' || j.id,
  CASE WHEN j.kind = 'loop' THEN 'notice' ELSE 'reply' END,
  j.channel,
  j.thread,
  j.reply_to,
  j.bot_id,
  CASE WHEN j.kind = 'loop' THEN 'loop' ELSE NULL END,
  NULL,
  COALESCE(j.loop_output, j.answer, ''),
  CASE
    WHEN j.status = 'answered' THEN 'pending'
    WHEN j.status = 'retrying' THEN 'retrying'
    WHEN j.status = 'done' AND j.noop = 1 THEN 'quiet'
    WHEN j.status = 'done' THEN 'delivered'
    WHEN j.status = 'failed' THEN 'failed'
    ELSE 'pending'
  END,
  j.delivery_attempts,
  j.delivery_failed_at,
  j.delivery_error,
  j.delivery_retry_at,
  j.created_at,
  j.updated_at
FROM legacy_jobs j
WHERE (j.answer IS NOT NULL OR j.loop_output IS NOT NULL OR j.status IN ('answered','retrying','failed'))
  AND NOT (j.kind IN ('scheduled','wake') AND j.status = 'scheduled');

INSERT INTO delivery_parts (delivery_id, seq, message_id, hash, sent_at, located, kind, uncertain_since)
SELECT 'delivery-' || p.job_id, p.seq, p.message_id, p.hash, p.sent_at, p.located, p.kind, p.uncertain_since
FROM legacy_job_parts p
WHERE EXISTS (SELECT 1 FROM deliveries d WHERE d.id = 'delivery-' || p.job_id);

INSERT INTO turn_steers (turn_id, seq, ts, message_id, at, text, chars, disposition, consumed, kind)
SELECT 'turn-' || s.job_id, s.seq, s.ts, s.message_id, s.at, s.text, s.chars, s.disposition, s.consumed, s.kind
FROM legacy_job_steers s
WHERE EXISTS (SELECT 1 FROM turns t WHERE t.id = 'turn-' || s.job_id);

INSERT INTO loop_rounds (
  id, loop_id, round, turn_id, status, outcome, trigger, late_ms, error, channel, thread_ts,
  message_id, root_message_id, last_line, started_at, finished_at
)
SELECT
  r.id,
  r.loop_id,
  r.round,
  CASE WHEN r.job_id IS NULL THEN NULL ELSE 'turn-' || r.job_id END,
  COALESCE(j.loop_round_status, j.status, 'done'),
  CASE
    WHEN j.status = 'done' AND j.noop = 1 THEN 'noop'
    WHEN j.status = 'done' THEN 'ok'
    WHEN j.status = 'failed' THEN 'failed'
    WHEN j.status IN ('cancelled','interrupted') THEN 'cancelled'
    ELSE NULL
  END,
  r.trigger,
  r.late_ms,
  j.error_text,
  j.channel,
  j.thread,
  (SELECT p.message_id FROM legacy_job_parts p WHERE p.job_id = r.job_id ORDER BY p.seq LIMIT 1),
  NULL,
  r.last_line,
  r.started_at,
  j.updated_at
FROM legacy_loop_rounds r
LEFT JOIN legacy_jobs j ON j.id = r.job_id
WHERE EXISTS (SELECT 1 FROM loops l WHERE l.id = r.loop_id);

INSERT INTO loop_rounds (
  loop_id, round, turn_id, status, outcome, trigger, late_ms, started_at, finished_at
)
SELECT
  h.loop_id,
  h.round,
  CASE WHEN h.job_id IS NULL THEN NULL ELSE h.job_id END,
  COALESCE(h.outcome, 'done'),
  h.outcome,
  h.trigger,
  h.late_ms,
  h.at_ms,
  h.at_ms
FROM legacy_round_history h
WHERE EXISTS (SELECT 1 FROM loops l WHERE l.id = h.loop_id)
  AND NOT EXISTS (
    SELECT 1 FROM loop_rounds r WHERE r.loop_id = h.loop_id AND r.round = h.round
  );

UPDATE loops
SET last_round = MAX(
  COALESCE(last_round, 0),
  COALESCE((SELECT MAX(round) FROM loop_rounds r WHERE r.loop_id = loops.id), 0)
);

UPDATE turns
SET loop_round_id = (
  SELECT r.id FROM loop_rounds r WHERE r.turn_id = turns.id LIMIT 1
)
WHERE loop_round_id IS NULL AND loop_id IS NOT NULL;

UPDATE conversations
SET active_turn_id = (
  SELECT t.id FROM turns t
  WHERE t.conversation_id = conversations.id AND t.status IN ('running','answered','retrying')
  ORDER BY t.updated_at DESC LIMIT 1
);

UPDATE turns
SET merged_into = (
  SELECT 'turn-' || t.merged_into FROM turns t
  WHERE t.id = turns.id AND turns.merged_into IS NOT NULL
)
WHERE merged_into IS NOT NULL AND merged_into NOT LIKE 'turn-%';

UPDATE notices SET channel = NULL WHERE channel IS NULL;

DROP TABLE legacy_job_attachments;
DROP TABLE legacy_job_steers;
DROP TABLE legacy_job_parts;
DROP TABLE legacy_job_runtime;
DROP TABLE legacy_jobs;
DROP TABLE legacy_loop_rounds;
DROP TABLE legacy_round_history;
DROP TABLE legacy_conversations;

CREATE INDEX idx_conversations_thread ON conversations(thread_id);
CREATE INDEX idx_turns_conversation_status ON turns(conversation_id, status);
CREATE UNIQUE INDEX idx_turns_conversation_active ON turns(conversation_id)
  WHERE status IN ('running','answered','retrying') AND conversation_id IS NOT NULL;
CREATE INDEX idx_turns_status ON turns(status);
CREATE INDEX idx_turns_loop ON turns(loop_id, loop_round_id);
CREATE UNIQUE INDEX idx_turns_dedupe ON turns(dedupe_id) WHERE dedupe_id IS NOT NULL;
CREATE UNIQUE INDEX idx_turns_name ON turns(name) WHERE name IS NOT NULL;
CREATE INDEX idx_schedules_due ON schedules(status, due_at);
CREATE INDEX idx_schedules_target_conversation ON schedules(target_conversation_id);
CREATE INDEX idx_loop_rounds_loop ON loop_rounds(loop_id, round);
CREATE INDEX idx_loop_rounds_started ON loop_rounds(started_at);
CREATE INDEX idx_loop_rounds_turn ON loop_rounds(turn_id);
CREATE INDEX idx_deliveries_state ON deliveries(state, retry_at);
CREATE INDEX idx_turns_created ON turns(created_at);
