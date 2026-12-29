---
"agent-relay": minor
---

Rework internals without changing user-facing behavior.

- Rebuild src and tests as TypeScript with stricter lint (`bun run typecheck`, oxlint over `src/` and `test/`).
- Consolidate the worker, pool, delivery, schedule, and loop runtimes into injected runtime classes wired in one place.
- The daemon's entry file moves from `src/cli.mjs` to `src/main.ts`.
- Make SQLite the single source of truth for job state so restarts resume exactly what was running.
- Fix streamed answers not being recorded in `job_parts`, and complete wake steers missing their message and steer blocks.

BREAKING: the daemon entry moved from `src/cli.mjs` to `src/main.ts`, and the state database migrates to schema 10. An existing service trigger still starts the old path until `service install` rewrites it.

Upgrade from a release whose daemon entry is `src/cli.mjs`:

1. Read these notes before changing the install.
2. Back up the state database `~/.config/agent-relay/relay-slack.db`, for example with `sqlite3 ~/.config/agent-relay/relay-slack.db ".backup relay-slack.before-upgrade.db"`.
3. `bun add -g github:35iter-cn/agent-relay#<tag>`, where `<tag>` is this release's tag.
4. `agent-relay service install`
5. If `service install` refuses with `drop-in-overrides-execstart <path>`, update that drop-in's `ExecStart` from `src/cli.mjs` to `src/main.ts`, run `systemctl --user daemon-reload`, then continue. `service install` never edits a drop-in.
6. `agent-relay restart`
7. Confirm `agent-relay status` is running and `agent-relay --version` matches the tag.

On macOS, `service install` cannot replace a trigger that is already loaded: instead of steps 4 to 6, run `agent-relay service uninstall` and then `agent-relay service install` (with `sudo` for a LaunchDaemon), which starts the new version. On Windows, run step 4 from the same kind of terminal (elevated or not) that registered the task.

Rolling back to an older tag does not downgrade the schema. To roll back, stop the daemon, restore the backup from step 2, reinstall the older tag, and rewrite the service trigger.
