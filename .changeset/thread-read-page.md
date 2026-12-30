---
"agent-relay": minor
---

`thread read` pages by time instead of per-bot cursors: every read returns at most three messages strictly below `--through <ts>`, oldest first, and reading further back means calling again with `--through` set to the oldest ts just returned — pages never repeat a message. The `--all`, `--bot` and `--before` flags all refuse as unknown options; the reader is always this round's `AGENT_RELAY_BOT`. Each message carries its Slack `ts` with no `cursor` in the output; scheduled and wake prompts carry the round's activation `<ts>`, a conversation restarted after a stall keeps its delivery id while its prompt activates at the restart moment, and loop rounds stay thread-free.
