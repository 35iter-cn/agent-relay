---
"agent-relay": minor
---

Round history entries now record the loop-round row id and the agent session id; `loop show-run`
prints both in its header line, so a finished round can be traced to the exact harness session
that ran it without touching SQLite. Rounds recorded before this change show `-`.
