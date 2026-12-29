---
"agent-relay": minor
---

The harness session id now has exactly one home: the job row of the run that used it (`jobs.agent_session_id`). Resume stamps the target at admission and the harness report corrects it; a conversation reload drops every stored handle at once, so the next message cold-starts exactly as before. `conversations` and `loop_rounds` no longer store session ids.

Loop round history moves from JSONL files into SQLite (`round_history`). The daemon start backfills existing ledgers idempotently, and so does `agent-relay service install` while no daemon runs (reruns are incremental top-ups; late appends during an upgrade window are picked up by the next start), and the data-layer cleanup — 30-day job retention, the 2000-job cap, thread pruning, ledger rotation — is retired: history is kept, deletion happens only at explicit roots and cascades along ownership. File TTLs (logs, command queue) are unchanged.

`loop log` / `loop show-run` keep their output shape but read the new store through the daemon-side queries; the transcript pointer is resolved per each runtime's real layout (omp/pi/claude jsonl, opencode db) — newest hit plus a `(+N more)` tail when several exist, nothing when none match. A configured agent command name resolves to its runtime by first word, so `claude-agent-acp` finds `.claude/projects`. `job_runtime` sheds five columns whose facts live elsewhere or had no reader.

The two stored transcript handles are gone as well: `conversations.harness_session_file` and `loop_rounds.harness_session_file` are dropped, so a path is never stored twice or at all. The stall watchdog keeps the handle the harness reported for a live round in memory and otherwise resolves the transcript from that round's session id; a round that predates the session-id column gets its id back from the ledger during the idempotent backfill, so history keeps pointing at real transcripts instead of degrading to `-`.
