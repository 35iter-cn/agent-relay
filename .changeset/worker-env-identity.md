---
"agent-relay": minor
---

Normalize worker environment passthrough: workers receive only `AGENT_RELAY_CONFIG_DIR` as a stable relay variable plus the relay shim on `PATH`, with no per-turn `AGENT_RELAY_*` identity, `AGENT_RELAY_PLATFORM`, or UAT override variables. CLI commands resolve the current turn from the harness session id (`PI_SESSION_ID`, `CODEX_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `GROK_SESSION_ID`, `OPENCODE_SESSION_ID`) via a read-only state database lookup, refuse ambiguous sessions explicitly, and record the session env source in `command-schedule` logs. Fixes same-bot multi-thread scheduling binding to the wrong conversation when pooled ACP workers reused stale spawn-time identity env.

BREAKING: scripts or tooling that read `AGENT_RELAY_BOT`, `AGENT_RELAY_CHANNEL`, `AGENT_RELAY_THREAD`, `AGENT_RELAY_CONVERSATION_ID`, `AGENT_RELAY_LOOP_ROUND_ID`, `AGENT_RELAY_SELF_CHAIN`, or `AGENT_RELAY_PLATFORM` from a worker shell must switch to the harness session env vars listed above (or `agent-relay schedule`/`conversation status`); the relay no longer passes those variables to workers. `AGENT_RELAY_CONFIG_DIR` remains for locating the daemon config directory.
