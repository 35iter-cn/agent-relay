# Product

What agent-relay is for, what it deliberately is not, and the behaviours the
product must keep. How to run it belongs in [`README.md`](../README.md); how the
code is layered belongs in [`DESIGN.md`](DESIGN.md).

## Positioning

agent-relay is a **single-user, self-hosted local daemon**. It bridges coding
agents already installed on the machine — pi, Claude Code (via
`claude-agent-acp`), Codex (`codex-acp`), OpenCode, Grok, omp — to Slack through Socket Mode. It is
not a hosted service, not an agent framework, and not a model provider: the
operator keeps the harnesses, logins, and model setup they already use; the
relay only starts them and posts their answers back.

One daemon per machine. Several bots in one Slack workspace can share channels
and threads. State lives under `~/.config/agent-relay/` (override with
`AGENT_RELAY_CONFIG_DIR`).

## Core flows

- **Conversation.** A human messages a bot in a channel or DM; the relay starts
  or resumes that bot's session for the thread and posts the answer back in the
  thread (chunked when long, with optional local-path media).
- **Multi-bot handoff.** `@`-mentions and bare replies route work between bots in
  the same thread; each `(thread, bot)` pair keeps its own session.
- **Schedule.** A one-shot wake runs an agent later and posts under the right
  thread or channel.
- **Loop.** A cron loop opens a fresh round on a clock, runs a prompt from
  `<configDir>/prompts/loops/<id>/`, and posts (or stays quiet) under the loop
  group.
- **Auto-wake.** A settled worker that later emits activity (for example a
  background command finishing) opens a synthetic auto-wake turn and posts in the
  same conversation thread, or the round's first message thread for loops; an empty
  auto-wake turn stays quiet.
- **Notices.** Stall, long-running, restart, and hop-cap events post as replyable
  status messages through the notice entry.

## Non-goals

- **Not an agent.** The relay does not plan, tool-call, or hold model config. It
  does not install harnesses, choose providers, or authenticate them.
- **No permission sandbox.** Tool approval is the harness's job (and the
  operator's settings). The relay does not gate commands or wrap the agent in a
  filesystem jail. ACP pools also declare no client terminal, filesystem, or
  elicitation capability, so agents use their own tools and no interactive ask
  UI is promised to them.
- **No `allowedUser` / channel whitelist.** Config accepts only `bots`,
  `groups`, `autoUpgrade`, `workdir` and `slackFormat` at the top level; unknown keys
  are refused. Any human in a channel where the bot is present can message it — by
  design. See [`SECURITY.md`](SECURITY.md).
- **Slack only for now.** The Slack context lives in `src/slack/` with a pure
  model, protocol adapters and action-named use cases registered in the DI container;
  kernel consumers inject the Slack use cases and read-only workspace metadata they
  need instead of a single platform facade.
- **No `update` / `rollback` commands.** Versions are tagged releases
  ([`release.md`](release.md)). A manual upgrade or rollback reads the target
  release notes, installs that tag, runs the steps the notes name, then runs
  `restart`. The daemon also follows newer official releases on its own unless
  `config.json` sets `"autoUpgrade": false`.

## Product invariants

- **Per-(thread, bot) sessions.** A conversation is keyed by `(thread, botId)`;
  Slack's inbound/routing label is `slack-<ts>-<botId>` and the harness worker session
  id is `conversation-<id>`. After `CONVERSATION_RELOAD_IDLE_MS` (30 minutes) of
  idle, the next conversation turn drops the harness session and starts cold.
- **Thread replies and block-aware delivery.** Answers post in-thread. Slack output
  uses Block Kit with an AST-derived plain `text` summary for notifications and
  previews; there is no `markdown_text` or plain-text rejection fallback. The default
  `"slackFormat": "markdown"` sends the agent's Markdown through Slack's `markdown`
  block (translated by Slack into headings, lists, tables and native paragraph
  spacing); `"slackFormat": "rich_text"` keeps the relay's AST renderer with explicit
  `rich_text` sections, nested lists with `indent`/`offset`, quotes, code blocks and
  `table` blocks capped at 100 rows, 20 columns and 10,000 cell characters per table
  and per message. Parts split on block boundaries (Slack: 8 000 characters per
  part): ordinary lists and code blocks move intact to the next part, and split
  tables repeat their header. Every turn delivers once, from its terminal
  `turn_settled` text; streamed deltas and tool-boundary narration are activity only,
  never messages. Loop rounds post their one terminal under the round title and stay
  quiet on NOOP.
- **SQLite recovery and graceful restart.** `relay-slack.db` (WAL) is the single
  source of truth, split into context-owned tables (including `conversations`,
  `turns`, `deliveries`, `schedules`, `loops`/`loop_rounds`, `notices`, `souls`, plus
  Slack routing and restart/meta tables). Unfinished
  work is recovered on boot. Schema migration 011 is a hard cutover that migrates
  legacy job rows best effort and drops the legacy tables; downgrading across
  it requires restoring the pre-upgrade backup. `restart` asks the
  daemon to exit `RESTART_EXIT_CODE` (75) once quiet; the startup trigger brings
  the new code up.
- **Automatic upgrades.** A supervised global install checks the latest official
  release at startup and every 6 hours. When it is newer and no turn is running or
  recently finished, the daemon backs up the state database, installs the tag, refreshes
  the startup trigger with the new package, and restarts gracefully; the new
  process posts `N1003`. Failures are logged and retried at the next check.
- **Worker directory.** Workers start in `workdir` (`~/code` by default). A
  missing or non-directory path falls back to the OS temp directory at each
  worker start.
- **Agent Sessions status.** Each bot reports thread progress with Slack's
  `agents.sessions.setStatus` (`processing` while work is in flight, `active`
  when the thread has no unfinished turn) and wires the native stop button to
  cancel that thread's work. Progress does not use emoji reactions.
- **Stuck-task notifications.** Stall silence / open-tool / first-frame watchdogs
  emit notices (e.g. N3001); long loop rounds emit N3002 and eventually park.
- **Config is `config.json` only.** Deployment identity (tokens, bots, groups)
  and the `autoUpgrade`, `workdir` and `slackFormat` settings live there. Runtime behaviour numbers live in code —
  `src/shared/limits.ts` — and change with a test, not a knob. The
  one exception is test-only: a UAT daemon may set `AGENT_RELAY_UAT_LIMITS`
  (comma-separated `key=ms`) to shorten named limits so time-based cases can
  run; only the daemon command (`src/cli/daemon.ts`) reads it, unknown keys or bad values refuse to start,
  active overrides are logged, it is stripped from worker environments, and an
  unset variable changes nothing.
- **One stable relay env plus harness session identity.** Worker processes
  inherit the user/daemon environment, while the relay strips its own per-turn
  variables (`AGENT_RELAY_CONVERSATION_ID`, `AGENT_RELAY_LOOP_ROUND_ID`,
  `AGENT_RELAY_BOT` / `CHANNEL` / `THREAD`, `AGENT_RELAY_SELF_CHAIN`,
  `AGENT_RELAY_KEY`), `AGENT_RELAY_PLATFORM`, and the test-only
  `AGENT_RELAY_UAT_LIMITS`. The only relay-specific worker variable is
  `AGENT_RELAY_CONFIG_DIR` (plus the relay shim prepended to `PATH`). CLI
  commands resolve the current turn from the harness session id exposed to its
  tool shells — `PI_SESSION_ID` (pi/omp), `CODEX_SESSION_ID`,
  `CLAUDE_CODE_SESSION_ID`, `GROK_SESSION_ID`, `OPENCODE_SESSION_ID` — through
  a read-only SQLite lookup, recovering the conversation or loop round
  plus channel, thread, and bot. An unresolved or ambiguous session is refused
  instead of guessing another thread. A new product knob is a `config.json`
  key, never an environment variable.
