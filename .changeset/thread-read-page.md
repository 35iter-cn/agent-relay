---
"agent-relay": minor
---

`thread read` pages by time instead of per-bot cursors: every read returns at most three messages, `--through <ts>` ends a page inclusively, the new `--before <ts>` pages strictly backwards, bounds must be seconds.microseconds, and each message carries its Slack `ts` with no `cursor` in the output; the `--all` and `--bot` flags are gone — the reader is always this round's `AGENT_RELAY_BOT`; scheduled and wake prompts carry the round's activation `<ts>`, a conversation restarted after a stall resumes with a fresh one, and loop rounds stay thread-free.
