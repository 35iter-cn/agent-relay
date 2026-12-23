-- the cold-start marker no longer serves only identity swaps: `conversation reload` sets the same column, and soul binding
-- and content changes set it too. The name follows the semantics, not the first feature that used it.
ALTER TABLE conversations RENAME COLUMN soul_reset_pending TO reset_pending;