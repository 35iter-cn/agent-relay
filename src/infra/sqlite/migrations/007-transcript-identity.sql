-- transcript identity convergence: every persisted harness session id lives on the job that ran.
-- The two *_session_file columns retire with the P-7b resolver; the runtime watchdog still reads them back through re-hydration.
ALTER TABLE jobs ADD COLUMN agent_session_id TEXT;
CREATE INDEX idx_jobs_conv_sid ON jobs(conversation_id, id) WHERE agent_session_id IS NOT NULL;
ALTER TABLE conversations DROP COLUMN agent_session_id;
ALTER TABLE conversations DROP COLUMN reset_session;
ALTER TABLE loop_rounds DROP COLUMN agent_session_id;
