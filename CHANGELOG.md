# agent-relay

## 0.3.1

### Patch Changes

- Keep the Slack socket connection alive through heartbeat jitter and recover from a silent socket: a missing pong is only declared after three ping intervals instead of one, and a stale connection whose socket never fires `close` settles and reconnects instead of leaving the daemon silently deaf until restart.

## 0.3.0

### Minor Changes

- `thread read` pages by time instead of per-bot cursors: every read returns at most three messages strictly below `--through <ts>`, oldest first, and reading further back means calling again with `--through` set to the oldest ts just returned — pages never repeat a message. The `--all`, `--bot` and `--before` flags all refuse as unknown options; the reader is always this round's `AGENT_RELAY_BOT`. Each message carries its Slack `ts` with no `cursor` in the output; scheduled and wake prompts carry the round's activation `<ts>`, a conversation restarted after a stall keeps its delivery id while its prompt activates at the restart moment, and loop rounds stay thread-free.

## 0.2.1

### Patch Changes

- Keep a loop round quiet when its answer ends on a standalone NOOP line: prose written above the quiet word is dropped with it, while reports that mention NOOP anywhere else still post as text.

## 0.2.0

### Minor Changes

- Follow official releases automatically, and keep one progress reaction while interjecting.

  - The daemon checks the latest official GitHub release at startup and every 6 hours. When that release is newer than the running version and no job is running or queued, it backs up the state database to `~/.config/agent-relay/backups/`, installs the tag, refreshes the service trigger, and restarts gracefully. The new version posts `N1003` with the old and new versions to the `system` group.
  - Set `"autoUpgrade": false` at the top level of `config.json` to turn this off. A failed upgrade is only logged and retried at the next check; when `service install` refuses, for example because a drop-in overrides `ExecStart`, the daemon does not restart.
  - `agent-relay service install` leaves the state database untouched while the daemon runs; the next daemon start migrates it. `--refresh` keeps an unchanged macOS or Windows trigger in place.
  - An accepted interject moves the progress reaction to the newest message on every harness, so only one message carries it.

- The daemon now mirrors its detailed log stream to `<configDir>/logs/<platform>/daemon-<day>.jsonl` under the same 72-hour retention as the event ledger, so installs whose supervisor discards stderr — launchd plists, the `up` path, scheduled tasks — leave an inspectable trail of connections, rotations and errors. An event loop that empties while idle, which previously ended the process with exit 0 in silence, is now logged once as `loop-drained` and anchored with a ref'd timer so the daemon stays up.
- Round history entries now record the loop-round row id and the agent session id; `loop show-run`
  prints both in its header line, so a finished round can be traced to the exact harness session
  that ran it without touching SQLite. Rounds recorded before this change show `-`.
- Round history entries now record the harness transcript path; `loop log` prints a header row plus
  each round's agent session id, and `loop show-run` prints the transcript pointer as its last header
  column — the exact file when the runtime reported one, otherwise a `read:` line pointing at where
  that runtime stores sessions. The kernel points at the transcript; it never parses it. Rounds
  recorded before this change show `-`.
- Rework internals without changing user-facing behavior.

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

- The harness session id now has exactly one home: the job row of the run that used it (`jobs.agent_session_id`). Resume stamps the target at admission and the harness report corrects it; a conversation reload drops every stored handle at once, so the next message cold-starts exactly as before. `conversations` and `loop_rounds` no longer store session ids.

  Loop round history moves from JSONL files into SQLite (`round_history`). The daemon start backfills existing ledgers idempotently, and so does `agent-relay service install` while no daemon runs (reruns are incremental top-ups; late appends during an upgrade window are picked up by the next start), and the data-layer cleanup — 30-day job retention, the 2000-job cap, thread pruning, ledger rotation — is retired: history is kept, deletion happens only at explicit roots and cascades along ownership. File TTLs (logs, command queue) are unchanged.

  `loop log` / `loop show-run` keep their output shape but read the new store through the daemon-side queries; the transcript pointer is resolved per each runtime's real layout (omp/pi/claude jsonl, opencode db) — newest hit plus a `(+N more)` tail when several exist, nothing when none match. A configured agent command name resolves to its runtime by first word, so `claude-agent-acp` finds `.claude/projects`. `job_runtime` sheds five columns whose facts live elsewhere or had no reader.

  The two stored transcript handles are gone as well: `conversations.harness_session_file` and `loop_rounds.harness_session_file` are dropped, so a path is never stored twice or at all. The stall watchdog keeps the handle the harness reported for a live round in memory and otherwise resolves the transcript from that round's session id; a round that predates the session-id column gets its id back from the ledger during the idempotent backfill, so history keeps pointing at real transcripts instead of degrading to `-`.

- Set the worker start directory with `workdir` in `config.json`.

  - `workdir` is an optional absolute or `~/` path shared by every bot; it defaults to `~/code`.
  - Each worker start checks that directory. When it is missing or is not a directory, the worker starts in the OS temp directory and logs a `workdir-fallback` warning instead of failing with `E2001`.

  BREAKING: `AGENT_RELAY_WORKDIR` is no longer read. Move its value to `"workdir"` in `config.json`.

## 0.1.0

### Minor Changes

- Introduce versioned releases.

  - Install and upgrade agent-relay by release tag (`bun add -g github:35iter-cn/agent-relay#v0.1.0`) instead of a commit sha.
  - Every release has a GitHub Release page with its changelog, and `CHANGELOG.md` records all versions.
  - Pull requests that change agent-relay include a changeset fragment; merging to `main` publishes the next version automatically.
