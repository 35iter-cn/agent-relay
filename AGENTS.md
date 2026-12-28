# AGENTS.md

How to change, test, and ship this repository. For what the project does and how to run it,
read [`README.md`](README.md) — that file is for the user; this one is for the agent making
changes. The code is the source of truth: this file points at it, it does not restate it.

## Non-negotiables

- **Never commit to `main` directly.** Branch, push, open a PR, squash-merge.
- **No secrets, no deployment identifiers in the sources.** Platform ids, channels, tenant or
  host names, and home-directory paths live in `~/.config/agent-relay/`, never here. The
  Slack manifest ships only as the anonymous template under `docs/slack-bot/`.
- **A new knob is a `config.json` key, never an environment variable.** The only environment
  variables are process identity: `HOME`, `AGENT_RELAY_CONFIG_DIR`, `AGENT_RELAY_WORKDIR`,
  `AGENT_RELAY_SESSIONS_DIR`, `AGENT_RELAY_PLATFORM`, and the per-turn
  `AGENT_RELAY_SELF_CHAIN` plus exactly one of `AGENT_RELAY_CONVERSATION_ID` /
  `AGENT_RELAY_LOOP_ROUND_ID`.
- **`bun test` green before a push.** `bun run e2e` green when the change touches stall
  handling or termination.
- **Source text is English.** Prompts, user-facing strings, and code comments are written in
  English; anything new or changed follows the same standard.

## Where the code lives

| Path | What |
| --- | --- |
| `src/cli.mjs` · `src/command.mjs` · `src/help.mjs` | the CLI: entry, command tree, help pages |
| `src/config.mjs` | config schema and paths |
| `src/runtime/` | the core loop: job lifecycle, stall, termination, delivery, reload, restart, prompts, replies |
| `src/jobs/` | job model, leases, delivery planning, media, signals |
| `src/loops/` | loop model, cron schedule, rounds, history |
| `src/notices/` | the notice service: emit, target, title |
| `src/souls/` | the identity library: the soul model |
| `src/threads/` | the thread cache and reads |
| `src/state/` | the state schema and atomic store (SQLite) |
| `src/platforms/` | the Slack adapter and shared helpers |
| `src/workers/` | the harness adapters (`pi`, `grok`, `omp`, `opencode`, `claude`) and the shared ACP |
| `src/service/` | the startup trigger: systemd, launchd, the logon task |
| `src/prompts/` | the prompt templates and the `messages/` notes |
| `src/shared/` | chunking, json, time, logging, retention, limits, mime, fs, boot |
| `src/conversations/` · `src/restart/` | CLI help for those commands; their logic is in `src/runtime/` |
| `docs/slack-bot/` | the Slack App manifest template and how to create a bot |
| `docs/loop-prompts.md` | how to write a loop: the directory, the main entry, and how a running loop evolves; `loop --help` prints its installed path |
| `test/` | one `*.test.mjs` per module; `test/e2e/` the process-level suites |

Find a thing by its area's directory name. The CLI-facing areas each carry a `help.mjs`
documenting their commands.

## Conventions that keep the design intact

- **Address a job by its SQLite row id**, not a display string. `conversations.id` and
  `loop_rounds.id` are the kernel's address; `slack-<ts>-<bot>` / `<loopId>-r<N>` are labels
  for logs and CLI.
- **The adapter is the only place that knows Slack.** The runtime reaches it through `ctx`,
  never through a platform name.
- **What the relay says on its own initiative goes through the notice entry**, and a notice
  posted at the channel top hands the thread to the bot that posted it.
- **One prompt, one file.** `src/runtime/prompts.mjs` only assembles; a template used by more
  than one prompt lives in its own file.
- **A rule the kernel can enforce belongs in code; a rule that needs a guess belongs in the
  prompt.** `NOOP` is a loop-round rule only: a round whose message is exactly `NOOP` after
  trimming is dropped whole; the word anywhere else in a body is text. Conversation-category
  replies are never filtered on it.
- **Delivery has two categories, decided by `isConversationCategory` (`src/jobs/model.mjs`).**
  Conversation, scheduled, wake, and auto-wake turns share one policy: every answer segment and
  every narration of `NARRATION_MIN_CHARS` or more posts as it ends, an empty turn is retried
  once, and a restart resumes the turn. A loop round drops narration and posts its first settle
  message at once, to the loop group under the round title; later settle messages of the same
  round reply into that message's thread; an empty or all-quiet round is quiet. A wake or
  schedule aimed at a loop round follows the round's rules: it threads under the round's
  message, or becomes the round's message when the round posted none, and never falls back to
  the default channel. The successor that resumes or restarts a loop round is a loop round too.
  Kinds still differ in prompts, reload, and notices.

## Tests

`bun test` runs `test/<module>.test.mjs`, one file per module. Name cases `TC-<group><n>` and
never renumber or reuse an id. Assert the behaviour, not the existence — when a fix involves a
number the user sees, assert that number. `test/fixtures/rpc-stub.mjs` is the in-process
worker double; `test/fixtures/rpc-hold.mjs` is the real child the e2e suites spawn.
`bun run e2e` runs `test/e2e/*.e2e.mjs`: real processes, real state, only the IM delivery
faked.

The first-turn prompt has a budget (`test/prompts.test.mjs`, `FIRST_TURN_PROMPT_BUDGET`).
Adding a capability the model must know about means raising that number on purpose and saying
why in the PR.

## Shipping

The daemon runs from an installed package, not a checkout, and bun is the prerequisite —
`src/cli.mjs`'s shebang is `#!/usr/bin/env bun`.

```bash
bun add -g github:35iter-cn/agent-relay#vX.Y.Z         # install a release tag
agent-relay service install                            # write the trigger (once)
agent-relay restart                                   # after an upgrade, pull the new code in
```

Releases follow Changesets — read [`docs/release.md`](docs/release.md): every PR that changes
the code carries a `.changeset/*.md` fragment, and merging to `main` runs
`.github/workflows/release.yml`, which bumps `package.json`, writes `CHANGELOG.md`, pushes the
annotated `vX.Y.Z` tag, and publishes the GitHub Release. `restart` asks the running daemon to
exit 75 once nothing is queued or running; the trigger pulls the new version back up. There is
no `update` or `rollback` command; roll back by reinstalling an older tag.

**`restart` tears down the worker cgroup.** An agent upgrading from inside its own relay turn
is in that cgroup, so send the reply first and request the restart last.

## Live verification

Real Slack/daemon checks run on a separate relay install with its own bots and workspace, never
the local daemon that serves your own session: install the pushed commit there, exercise its
bots, and leave the local install alone. Restarting or reinstalling the local relay tears down
the worker running you. Unit tests and `bun run e2e` stay local. Which machine and workspace
that is lives outside this repository.