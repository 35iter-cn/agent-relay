-- Loop round history moves off JSONL into the state db. Event fields only — the session id lives on job rows
-- and is derived through the round's own job at read time, never copied here.
CREATE TABLE round_history (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id     TEXT    NOT NULL UNIQUE,
  loop_id    TEXT    NOT NULL,
  round      INTEGER NOT NULL,
  round_id   INTEGER,
  job_id     TEXT,
  at_ms      INTEGER NOT NULL,
  trigger    TEXT,
  outcome    TEXT,
  error      TEXT,
  output     TEXT,
  late_ms    INTEGER,
  message_id TEXT,
  key        TEXT,
  bot        TEXT
) STRICT;

CREATE INDEX idx_round_history_loop ON round_history(loop_id, round);