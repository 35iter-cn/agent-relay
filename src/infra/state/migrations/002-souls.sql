-- identity library: name → content. Global and shared across bots; a session only remembers
-- on conversations.soul_id which one it uses. content is tone data injected into the prompt, not instructions.
CREATE TABLE souls (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE,
  content    TEXT NOT NULL,
  created_by TEXT,                 -- bot id / slack user id / terminal
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

-- the identity in use; empty means none is loaded. soul_reset_pending means the next round must swap the harness session
-- before sending the prompt: an identity is swapping the person, not quietly editing the prompt.
ALTER TABLE conversations ADD COLUMN soul_id INTEGER REFERENCES souls(id);
ALTER TABLE conversations ADD COLUMN soul_reset_pending INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_conv_soul ON conversations(soul_id) WHERE soul_id IS NOT NULL;