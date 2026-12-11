-- 一条 notice 不再能把回复指到别的会话：它永远属于自己那条消息开的 thread，回复先 steer
-- 那一轮，只有没有 turn 在跑时才开新 job。绑定列与它的索引一起退场。
DROP INDEX IF EXISTS idx_notices_bound;
ALTER TABLE notices DROP COLUMN bound_conversation_id;
