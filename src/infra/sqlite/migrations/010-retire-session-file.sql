-- Transcript paths derive from the job's session id plus each runtime's layout; neither stored handle stays.
ALTER TABLE conversations DROP COLUMN harness_session_file;
ALTER TABLE loop_rounds DROP COLUMN harness_session_file;