---
"agent-relay": minor
---

Follow official releases automatically, and keep one progress reaction while interjecting.

- The daemon checks the latest official GitHub release at startup and every 6 hours. When that release is newer than the running version and no job is running or queued, it backs up the state database to `~/.config/agent-relay/backups/`, installs the tag, refreshes the service trigger, and restarts gracefully. The new version posts `N1003` with the old and new versions to the `system` group.
- Set `"autoUpgrade": false` at the top level of `config.json` to turn this off. A failed upgrade is only logged and retried at the next check; when `service install` refuses, for example because a drop-in overrides `ExecStart`, the daemon does not restart.
- `agent-relay service install` leaves the state database untouched while the daemon runs; the next daemon start migrates it. `--refresh` keeps an unchanged macOS or Windows trigger in place.
- An accepted interject moves the progress reaction to the newest message on every harness, so only one message carries it.
