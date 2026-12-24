-- a notice can no longer point a reply at another session: it always belongs to the thread its own message opened, a reply first steers
-- that round, and opens a new job only when no turn is running. The binding column and its index leave together.
DROP INDEX IF EXISTS idx_notices_bound;
ALTER TABLE notices DROP COLUMN bound_conversation_id;