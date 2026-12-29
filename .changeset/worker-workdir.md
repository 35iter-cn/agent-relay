---
"agent-relay": minor
---

Set the worker start directory with `workdir` in `config.json`.

- `workdir` is an optional absolute or `~/` path shared by every bot; it defaults to `~/code`.
- Each worker start checks that directory. When it is missing or is not a directory, the worker starts in the OS temp directory and logs a `workdir-fallback` warning instead of failing with `E2001`.

BREAKING: `AGENT_RELAY_WORKDIR` is no longer read. Move its value to `"workdir"` in `config.json`.
