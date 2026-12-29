---
"agent-relay": minor
---

Round history entries now record the harness transcript path; `loop log` prints a header row plus
each round's agent session id, and `loop show-run` prints the transcript pointer as its last header
column — the exact file when the runtime reported one, otherwise a `read:` line pointing at where
that runtime stores sessions. The kernel points at the transcript; it never parses it. Rounds
recorded before this change show `-`.
