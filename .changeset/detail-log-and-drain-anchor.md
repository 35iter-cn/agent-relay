---
"agent-relay": minor
---

The daemon now mirrors its detailed log stream to `<configDir>/logs/<platform>/daemon-<day>.jsonl` under the same 72-hour retention as the event ledger, so installs whose supervisor discards stderr — launchd plists, the `up` path, scheduled tasks — leave an inspectable trail of connections, rotations and errors. An event loop that empties while idle, which previously ended the process with exit 0 in silence, is now logged once as `loop-drained` and anchored with a ref'd timer so the daemon stays up.
