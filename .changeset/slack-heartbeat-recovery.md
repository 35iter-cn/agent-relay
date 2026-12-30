---
"agent-relay": patch
---

Keep the Slack socket connection alive through heartbeat jitter and recover from a silent socket: a missing pong is only declared after three ping intervals instead of one, and a stale connection whose socket never fires `close` settles and reconnects instead of leaving the daemon silently deaf until restart.
