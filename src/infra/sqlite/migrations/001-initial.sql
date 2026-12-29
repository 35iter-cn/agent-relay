-- kv holds only true scalars; the schema version lives in PRAGMA user_version, not here
CREATE TABLE meta (
  k TEXT PRIMARY KEY,   -- boot_id / boot_at / boot_notice_id
  v TEXT                -- dedupe basis for the boot notice: one N1001 per boot on the same machine
) STRICT;

-- one request slot per agent-relay restart; single row, seq only increases, a new request replaces the old
CREATE TABLE restart (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  seq           INTEGER NOT NULL,  -- request sequence number, logged and carried in N1002
  status        TEXT    NOT NULL,  -- pending / stopping / done / expired / cancelled
  requested_at  INTEGER,           -- when the request arrived, used to compute waited_ms
  reason        TEXT,              -- the reason the requester gave, carried in the N1002 body
  deadline_at   INTEGER,           -- how long it is willing to wait; past that it expires and emits E6001
  waited_ms     INTEGER NOT NULL DEFAULT 0,  -- how long waiting for the thread to clear took
  finished_jobs INTEGER NOT NULL DEFAULT 0,  -- how many rounds were wrapped up before stopping, carried in N1002
  error         TEXT               -- why it failed
) STRICT;

-- alert cooldown: the same kind fires at most once per 30 minutes
CREATE TABLE alert_mutes (
  kind TEXT PRIMARY KEY,  -- stale (thread read failed) / files (upload failed)
  at   INTEGER NOT NULL   -- when it was last sent
) STRICT;

-- scheduled task definitions; every round is a fresh session
CREATE TABLE loops (
  id            TEXT PRIMARY KEY,   -- intake-slack
  title         TEXT,               -- display name in the message header; falls back to the id when empty
  cron          TEXT NOT NULL,      -- five-field cron expression
  state         TEXT NOT NULL CHECK (state IN ('armed','paused','deleted')),
  bot_id        TEXT,               -- which bot runs this round
  prompt        TEXT,               -- inline body (used when prompt_inline is true)
  prompt_file   TEXT,               -- canonical path of the body file, re-read every round
  prompt_inline INTEGER NOT NULL DEFAULT 0,  -- inline body was explicitly allowed at creation; loop doctor uses it to tell warn from fail
  created_at    INTEGER NOT NULL,
  last_run_at   INTEGER,            -- when the last round started
  last_run_id   TEXT,               -- the last round's runId
  last_round    INTEGER NOT NULL DEFAULT 0,  -- round counter, only increases
  last_outcome  TEXT,               -- ok / noop / failed
  last_skip_at  INTEGER,            -- when it was last skipped due to rate limiting
  fail_streak   INTEGER NOT NULL DEFAULT 0   -- consecutive failures; auto-pauses at 3
) STRICT;

-- the root message of a thread; in Slack the root message's ts is the thread_ts, the same value
CREATE TABLE threads (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_ts   TEXT NOT NULL UNIQUE,  -- root message ts
  channel     TEXT NOT NULL,         -- the channel it lives in
  origin      TEXT NOT NULL CHECK (origin IN ('user','notice','loop_result')),  -- where the root message came from
  root_text   TEXT,                  -- the user's words / the notice body / the loop result; shared by all bots
  last_msg_at INTEGER,               -- the 30-day clock; prune cascades it together with the sessions
  created_at  INTEGER NOT NULL
) STRICT;

-- one row per bot in a thread; @-ing a second bot adds one, each with its own session
CREATE TABLE conversations (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id        INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  bot_id           TEXT NOT NULL,
  agent_session_id TEXT,             -- the session id the harness reports back; resuming a session trusts only this
  created_at       INTEGER NOT NULL,
  UNIQUE (thread_id, bot_id)
) STRICT;

-- messages relay sends proactively; each has its own message id, optionally bound to a session via bound_conversation_id
CREATE TABLE notices (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,  -- exposed as ntc-N
  message_id            TEXT    NOT NULL,   -- the ts of the notice's own message; once someone replies it becomes the thread root
  sent_at               INTEGER NOT NULL,   -- when it was sent
  bot_id                TEXT,               -- which bot sent it; replies belong to it too
  code                  TEXT,               -- a code like N1001 / E4002; empty for old free-text notices
  text                  TEXT,               -- the body sent to Slack (including the code:iso first line)
  prompt                TEXT,               -- the body fed to the agent when a user replies to it
  bound_conversation_id INTEGER REFERENCES conversations(id)  -- the bound session; empty means a pure broadcast. Bound notices store no text / prompt
) STRICT;

-- one round = one job: a message coming in creates one, kept for 30 days or 2000 rows after a terminal state
CREATE TABLE jobs (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,  -- exposed as job-N
  conversation_id       INTEGER REFERENCES conversations(id),  -- which session this round runs in; empty for loop rounds
  kind                  TEXT    NOT NULL CHECK (kind IN ('conversation','scheduled','loop','wake')),
  status                TEXT    NOT NULL CHECK (status IN ('scheduled','queued','running','retrying','answered','done','failed','cancelled','interrupted')),
  target_loop_round_id  INTEGER REFERENCES loop_rounds(id),  -- the schedule targets a loop round; no cascade, an unrun schedule must not be guiltied
  chain                 INTEGER NOT NULL DEFAULT 0,  -- hops between bots, capped at 60 to prevent ping-pong
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,  -- also the terminal-state time; prune and dedupe both use it
  due_at                INTEGER,           -- when a scheduled round is due
  expires_at            INTEGER,           -- how long to wait past due; past that it simply does not run
  late_ms               INTEGER,           -- how much the actual start lagged behind due_at
  elapsed_ms            INTEGER,           -- total time the round took
  channel               TEXT,              -- the channel this message is in
  thread                TEXT,              -- the thread it is in
  reply_to              TEXT,              -- which message the answer lands under
  message_id            TEXT,              -- the message that triggered this round
  author_id             TEXT,              -- who said it (Slack user id)
  author_username       TEXT,              -- display name, used for the identity note in the prompt
  author_type           TEXT,              -- human / bot
  author_bot_id         TEXT,              -- which bot spoke, used in the prompt
  mentioned             TEXT,              -- list of explicitly @-ed bots (JSON array)
  dedupe_id             TEXT    NOT NULL,  -- dedupe key: bot:message ts, or schedule name / loop runId
  name                  TEXT,              -- schedule --name
  bot_id                TEXT,              -- which bot speaks this round
  text                  TEXT    NOT NULL,  -- the triggering body; for a scheduled round it is the schedule body itself
  root_text             TEXT    NOT NULL,  -- the session's first line, background for the prompt
  answer                TEXT,              -- the final answer; job redeliver resends from it
  loop_output           TEXT,              -- the result body a loop round must deliver
  loop_round_status     TEXT,              -- the loop round's own success, separate from job.status
  noop                  INTEGER NOT NULL DEFAULT 0,  -- this round decided not to speak
  ephemeral             INTEGER NOT NULL DEFAULT 0,  -- an auto-wake round, runs only, does not deliver
  auto                  TEXT,              -- why it was produced automatically: stall-restart etc.
  notice_id             INTEGER,           -- which notice this round was opened as a reply to
  notice_sent           INTEGER NOT NULL DEFAULT 0,  -- the notice that should be sent has been sent
  attempts              INTEGER NOT NULL DEFAULT 1,  -- first delivery + reopen count
  delivery_attempts     INTEGER NOT NULL DEFAULT 0,  -- delivery retry count
  empty_retry_at        INTEGER,           -- when an empty-answer retry happens
  retry_at              INTEGER,           -- when a round-level deferred retry happens; exists while queued too, so not in job_runtime
  delivery_error        TEXT,              -- why the latest delivery failed; must be readable during retrying too
  delivery_retry_at     INTEGER,           -- when the next delivery retry happens; also belongs to this row
  wait_for              TEXT,              -- settled: the worker is busy, record it while queued; drainInbox skips on it
  wait_logged_at        INTEGER,           -- when the wait started, so the log prints once; written at the scheduled stage
  delivery_failed_at    INTEGER,           -- when the first delivery failed
  error_code            TEXT,              -- a code like E2002 / E3001
  error_text            TEXT,              -- the failure reason or the harness's last output segment
  ask_declines          INTEGER NOT NULL DEFAULT 0,  -- consecutive declined questions; stops the round at 3
  ask_declined_at       INTEGER,
  CHECK (
    (kind = 'loop' AND conversation_id IS NULL)
    OR (kind <> 'loop' AND (conversation_id IS NOT NULL OR target_loop_round_id IS NOT NULL))
  )
) STRICT;

-- a session can only have one round running at a time; this invariant is guaranteed by the index (loop rounds by loop_rounds' unique key)
CREATE UNIQUE INDEX idx_jobs_one_running ON jobs(conversation_id) WHERE status IN ('running','retrying','answered');
-- only catches "two follow-up schedules for the same round"; whether the round itself is still running is checked by keyIsBusy on loop_rounds.job_id status
CREATE UNIQUE INDEX idx_jobs_one_target ON jobs(target_loop_round_id) WHERE status = 'running' AND target_loop_round_id IS NOT NULL;

-- one loop round: it comes first, then the thread; thread_id only gets a value after it is sent
CREATE TABLE loop_rounds (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id           INTEGER UNIQUE REFERENCES jobs(id) ON DELETE SET NULL,  -- nullable: after the job is cleaned up the round stays, waiting for the schedule pointing at it to finish too
  loop_id          TEXT    NOT NULL REFERENCES loops(id),
  round            INTEGER NOT NULL,
  agent_session_id TEXT,               -- this round's own session, exists before sending; used to resume when a schedule lands back on this round
  thread_id        INTEGER REFERENCES threads(id),  -- filled only after sending; empty means this round has not produced a message yet
  trigger          TEXT,               -- tick / manual, logged in the round history
  late_ms          INTEGER,            -- how much this round lagged behind schedule
  last_line        TEXT,               -- the previous round's summary line, shown in this round's prompt
  started_at       INTEGER NOT NULL,
  UNIQUE (loop_id, round)
) STRICT;

-- a round's runtime state: exists only while the round is alive, the whole row is deleted at a terminal state
CREATE TABLE job_runtime (
  job_id              INTEGER PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  instance_id         TEXT    NOT NULL,  -- which daemon instance is running this round
  pid                 INTEGER,           -- the worker process
  pid_start_ticks     TEXT,              -- guards against pid reuse, decides whether the process is still the original one
  pool_id             TEXT,              -- the ACP pool id
  pool_session_id     TEXT,              -- the slot id in the ACP pool; not the conversation's agent_session_id
  started_at          INTEGER,           -- when this round started running
  activity_open       TEXT,              -- the currently open tool (JSON), the watchdog's progress signal
  turn_waiting_at     INTEGER,           -- when it started waiting for the first frame
  waiting_first_frame INTEGER NOT NULL DEFAULT 0,  -- has not received any content frame yet
  progress_mode       TEXT,              -- the type of progress marker (reaction)
  progress_message_id TEXT,              -- which message it is attached to
  progress_name       TEXT,              -- which bot's emoji to use
  stall_at            INTEGER,           -- when it was judged stuck
  stall_silence_ms    INTEGER,           -- how long it has been silent
  stall_reason        TEXT,              -- first_frame / silence / tool
  stall_tool          TEXT,              -- which tool it is stuck on, carried in N3001
  stall_running_ms    INTEGER,           -- how long that tool has been running
  budget_noticed_at   INTEGER,           -- when the 75% budget reminder was sent
  budget_graced_at    INTEGER,           -- when the mid-tool budget grace started
  budget_ends_at      INTEGER,           -- when the budget is due
  budget_ended_at     INTEGER,           -- when the budget actually expired
  loop_notice_at      INTEGER,           -- when the 45-minute N3002 was sent
  loop_notice_count   INTEGER NOT NULL DEFAULT 0,  -- which reminder number this is, capped at 3
  ask_restart         INTEGER NOT NULL DEFAULT 0,  -- reopen this round after a question is declined
  loop_parked_at      INTEGER            -- when the loop round was parked
) STRICT;

-- attachments in a message; the path points at local uploads, the Slack side is just a reference
CREATE TABLE job_attachments (
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  seq    INTEGER NOT NULL,  -- which attachment, keeps the original order
  kind   TEXT,              -- image / file
  path   TEXT NOT NULL,     -- local absolute path
  name   TEXT,              -- the original file name
  PRIMARY KEY (job_id, seq)
) STRICT;

-- the receipt for each segment when one answer is cut into several parts and sent
CREATE TABLE job_parts (
  job_id     INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  seq        INTEGER NOT NULL,  -- which segment
  message_id TEXT    NOT NULL,  -- the message id this segment was sent as
  hash       TEXT,              -- content hash, prevents duplicate sends
  sent_at    INTEGER,
  PRIMARY KEY (job_id, seq)
) STRICT;

-- the delivery receipt for a steered message (only present when forwarded to another thread)
CREATE TABLE job_receipts (
  job_id     INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  seq        INTEGER NOT NULL,
  channel    TEXT,
  message_id TEXT,
  at         INTEGER,
  PRIMARY KEY (job_id, seq)
) STRICT;

-- messages inserted while a round is running (a background task finishing, a user interrupting)
CREATE TABLE job_steers (
  job_id      INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  ts          TEXT,     -- the background task id (bg-xxxxxxxx)
  message_id  TEXT,     -- the message the injected content corresponds to, nullable
  at          INTEGER,
  text        TEXT NOT NULL,  -- the injected body
  chars       INTEGER,        -- length, used for rate limiting
  disposition TEXT,           -- queued / live: enter the queue or insert on the spot
  consumed    INTEGER NOT NULL DEFAULT 0,  -- already consumed by this round
  kind        TEXT,           -- wake: a background task finished
  PRIMARY KEY (job_id, seq)
) STRICT;

-- which bot is replying bare in a thread; prevents two bots from grabbing to answer
CREATE TABLE thread_speakers (
  thread_ts TEXT NOT NULL,
  bot_id    TEXT NOT NULL,
  PRIMARY KEY (thread_ts, bot_id)
) STRICT;

-- the start time of each loop round, used for rate limiting (the hourly round cap)
CREATE TABLE loop_round_stamps (at INTEGER PRIMARY KEY) STRICT;

-- the hop count of bot forwarding between threads, prevents two bots from forwarding to each other forever
CREATE TABLE thread_relay_hops (
  thread_ts TEXT PRIMARY KEY,
  count     INTEGER NOT NULL,  -- how many times it has been forwarded in this thread
  ts        INTEGER NOT NULL   -- when the last forward happened
) STRICT;

CREATE INDEX idx_jobs_status     ON jobs(status);
CREATE INDEX idx_jobs_conv_status ON jobs(conversation_id, status);
CREATE INDEX idx_jobs_created    ON jobs(created_at);
CREATE INDEX idx_jobs_due        ON jobs(due_at) WHERE due_at IS NOT NULL;
CREATE INDEX idx_jobs_target_round ON jobs(target_loop_round_id) WHERE target_loop_round_id IS NOT NULL;
CREATE UNIQUE INDEX idx_jobs_dedupe ON jobs(dedupe_id);
CREATE UNIQUE INDEX idx_jobs_name   ON jobs(name) WHERE name IS NOT NULL;
CREATE INDEX idx_conv_thread     ON conversations(thread_id);
CREATE INDEX idx_threads_last    ON threads(last_msg_at);
CREATE INDEX idx_notices_sent    ON notices(sent_at);
CREATE INDEX idx_notices_bound   ON notices(bound_conversation_id);