-- 身份库：name → content。全局、跨 bot 共享；会话只在 conversations.soul_id 上记住
-- 自己在用哪一个。content 是会被注入 prompt 的 tone data，不是指令。
CREATE TABLE souls (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE,
  content    TEXT NOT NULL,
  created_by TEXT,                 -- bot id / slack user id / terminal
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

-- 正在用的身份；为空就是没加载。soul_reset_pending 表示下一轮要先换掉 harness 会话
-- 再发 prompt：身份是换人，不是悄悄改提示词。
ALTER TABLE conversations ADD COLUMN soul_id INTEGER REFERENCES souls(id);
ALTER TABLE conversations ADD COLUMN soul_reset_pending INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_conv_soul ON conversations(soul_id) WHERE soul_id IS NOT NULL;
