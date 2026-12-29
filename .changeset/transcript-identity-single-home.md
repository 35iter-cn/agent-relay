---
"agent-relay": minor
---

The harness session id now has exactly one home: the job row of the run that used it (`jobs.agent_session_id`). Resume stamps the target at admission and the harness report corrects it; a conversation reload drops every stored handle at once, so the next message cold-starts exactly as before. `conversations` and `loop_rounds` no longer store session ids.

Loop round history moves from JSONL files into SQLite (`round_history`). `agent-relay service install` backfills existing ledgers idempotently (reruns are incremental top-ups; late appends during an upgrade window are picked up by the next start), and the data-layer cleanup — 30-day job retention, the 2000-job cap, thread pruning, ledger rotation — is retired: history is kept, deletion happens only at explicit roots and cascades along ownership. File TTLs (logs, command queue) are unchanged.

`loop log` / `loop show-run` keep their output shape but read the new store through the daemon-side queries; the transcript pointer is resolved per each runtime's real layout (omp/pi/claude jsonl, opencode db) — newest hit plus a `(+N more)` tail when several exist, nothing when none match. `job_runtime` sheds five columns whose facts live elsewhere or had no reader.
