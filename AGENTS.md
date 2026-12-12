# AGENTS.md

Conventions for anyone — human or agent — changing this repository. Read
`README.md` first: its **Design rules** section is the architecture contract and
is not repeated here.

## Non-negotiables

- **Never commit to `main` directly.** Branch, push, open a PR, squash-merge.
- **No secrets, no deployment identifiers in the sources.** Platform ids, channels,
  tenant or host names, and personal home-directory paths live in
  `~/.config/agent-relay/` (or other local config) — never in this repository.
  Slack App manifests ship only as the anonymous template under `docs/slack-bot/`.
- **Configuration is the config file's job.** A new knob is a key in `config.json` — a
  default under `relay` in `src/config.mjs` when it needs a default — and never an
  environment variable. The only environment variables are process identity: `HOME`,
  `AGENT_RELAY_CONFIG_DIR`, `AGENT_RELAY_WORKDIR`, `AGENT_RELAY_SESSIONS_DIR`,
  `AGENT_RELAY_PLATFORM`, and the per-turn `AGENT_RELAY_SELF_CHAIN` plus exactly one of
  `AGENT_RELAY_CONVERSATION_ID` / `AGENT_RELAY_LOOP_ROUND_ID` (row id for this turn),
  because the config file cannot say where it lives. The README's config tables are the
  inventory; a new key lands there in the same commit.
- **`bun test` green before a push.** `bun run e2e` green when the change touches
  stall handling or termination.

- **Kernel address is the SQLite row id**, not a global string `key`. Conversation
  turns hang on `conversations.id`; loop follow-ups on `loop_rounds.id`. Worker maps
  and busy checks use that address. The display string (`slack-<ts>-<bot>` /
  `<loopId>-r<N>`) is for logs, CLI, and harness titles only.
- **Anything the relay says on its own initiative goes through the notice entry**, and a notice posted at the channel top is a handover: it belongs to the bot that posted it, and a reply opens the ordinary conversation on that root (`slack-<notice ts>-<bot>`), with the notice body as context. A notice can never point its reply at another conversation. Because the reply is addressed to whatever runs in that thread, **it steers first**: while a turn is running there it interjects that turn, and only when nothing is running does it start a job. A delivered result is finished work; the reply is a new conversation. An explicit `@` in the notice thread hands the conversation to the mentioned bot, and a bot→bot handoff never inherits an older conversation key.
- **A notice names its group.** The group table is configuration (`config.json`),
  never a constant in the sources; a group that is not configured falls back to
  `defaultGroup` with one warning instead of dropping the notice. `notice emit`
  targets with `--channel`: a configured group name goes to that group's channel, a
  channel id goes there directly, a bare `--thread` must resolve to the thread's own
  channel (conversation state, then the thread cache) and refuses when it cannot.
- **Notices are not pruned, and every notice carries its payload.** `emit` stores `text`/`prompt` for every notice, because the state document is rewritten as a whole (one snapshot per flush window) and a body that lives only in the platform cannot come back after a restart.
- **A steer is a row, not a memory.** A message that joins a turn already running is written to `job_steers` the moment it lands and marked consumed when the turn takes it. A restart rebuilds the list from those rows; the in-memory `job.steers` is a projection, and the resend of an unconsumed steer asks the database, not that list.

## Tests

`bun test` runs `test/<module>.test.mjs`, one file per module. Name cases
`TC-<group><n>` — `TC-ST16` for stall, `TC-V3` for prompt variants, `TC-LP<n>` /
`TC-LR<n>` / `TC-LC<n>` for loop records, loop rounds and the loop CLI. Ids are stable and get
reused in PR notes; never renumber them.

Assert the behaviour, not the existence. When a fix involves a number a user will
see, assert that number. A case that would also pass on the broken code proves
nothing.

`test/fixtures/rpc-stub.mjs` is the in-process worker double for unit tests;
`test/fixtures/rpc-hold.mjs` is the real child the e2e suites spawn. Both speak the
RPC surface, because RPC is the only worker mode.

`bun run e2e` runs `test/e2e/*.e2e.mjs`: real child processes, real state, event
and event files, real command queue — only the IM delivery is faked. It is not
part of `bun test`, because it takes seconds instead of milliseconds.

- **The first-turn prompt has a budget** (`test/prompts.test.mjs` `FIRST_TURN_PROMPT_BUDGET`). Adding a capability the model must know about means raising the number on purpose and saying why in the PR, never letting the guard be the thing that decides.
- **A rule the relay can enforce belongs in code.** Formatting the renderer requires, a retry, a fallback — if a function can do it, the model should not be asked to remember it. A new prompt line means deleting one, and the prompt budget in `test/prompts.test.mjs` caps what the model is asked to carry.
- **Only the rule that has an exact answer is enforced.** Where a judgement would need a guess — which line is the message, which lines are working notes — the prompt carries the instruction and the kernel stays out of it; `NOOP` is enforced precisely because a whole body either is that word or is not.

## Deploying

The daemon runs from an installed package, not a checkout, and bun is the prerequisite:
`bin/agent-relay`'s shebang is `#!/usr/bin/env bun`, so a machine without bun cannot run
it at all.

```bash
bun add -g github:35iter-cn/agent-relay#<tag>   # the package; public repo, no credentials
agent-relay service install                     # write this platform's trigger (once)
agent-relay restart                             # after an upgrade, the trigger pulls the new code in
```

`service install` writes the trigger — a systemd user unit, a LaunchAgent, or a logon
task. On Linux the unit runs the daemon through your login shell
(`$SHELL -lc 'exec <bun> <cli> serve'`), so the PATH your shell configures reaches the
workers: a bash user keeps it in `~/.profile` (a login shell does not read `~/.bashrc`),
a fish user in `config.fish`. With no usable `$SHELL` it falls back to
`[bun, the package's cli.mjs, serve]`. It never writes a checkout path. `agent-relay restart`
asks the running daemon to exit 75 once its rounds are done; the trigger pulls the new
version back up. The upgrade is the package manager line plus one `restart` — there is no
`update` or `rollback` command, and the trigger does not change across versions because the
package directory carries none.

## Where things live

| Path | What |
| --- | --- |
| `src/runtime/core.mjs` | job lifecycle, stall detection, termination, delivery |
| `src/jobs/` | job model, leases, delivery planning, session signals |
| `src/platforms/` | the Slack adapter + shared helpers |
| `src/workers/` | harness adapters (`pi`, `grok`, `omp`, `opencode`); shared ACP in `acp.mjs`, the opencode HTTP client in `opencode-server.mjs` |
| `src/prompts/` | prompt templates; a same-named file under `~/.config/agent-relay/prompts/` wins |
| `src/state/`, `src/notices/` | state schema + atomic store, replyable notices |
| `docs/slack-bot/` | default Slack App Manifest + how to create a bot |
| `docs/uat-multi-bot.md` | live Slack Web UAT checklist (no platform ids in-repo) |
| External binaries | Called by name from `PATH` (`pi`, `agent-relay`); the systemd user environment (`~/.config/environment.d/`) owns `PATH`, so neither the unit nor the sources set it |
