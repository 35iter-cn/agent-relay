<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-wordmark-light.svg">
    <img src="docs/assets/logo-wordmark-light.svg" width="320" alt="agent-relay">
  </picture>
</p>

<p align="center">
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

# agent-relay

**Control your local coding agents from Slack.**

agent-relay is a self-hosted daemon that puts the coding agents already installed on your machines — **pi, Claude Code, Codex, OpenCode, Grok and omp** — behind Slack bots. Message a bot, and the agent runs where your code lives, keeps each thread's conversation separate, and posts the answer back in the thread. It also runs agents on schedules and cron loops, and posts status notices you can reply to.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Runtime: Bun ≥ 1.1](https://img.shields.io/badge/runtime-Bun%20%E2%89%A5%201.1-fbf0df)](https://bun.sh)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-architecture-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-architecture-light.svg">
    <img src="docs/assets/hero-architecture-light.svg" alt="agent-relay architecture">
  </picture>
</p>

## Demo

https://github.com/user-attachments/assets/e1dbeb2e-fe96-473b-ae8e-ef2a9866830c

60-second overview: multi-agent `@mention` routing → single-thread multi-bot collaboration → natural-language cron loop with auto-verification.

[简体中文版](https://github.com/user-attachments/assets/96ad2fe8-2fe4-4061-a834-cecb709d0c98) · [All demo scenes](./docs/demo/README.md)

## Why agent-relay

- **One Slack workspace for all your local agents.** Give each agent its own Slack bot and pick its harness in config: `pi` over RPC, `omp`, `grok`, `claude` (`claude-agent-acp`) and `codex` (`codex-acp`) over pooled ACP, or `opencode` over its local HTTP/SSE server. You keep the agents and model setup you already use — the relay config holds only Slack tokens (no LLM provider keys), there is no hosted service, and your code stays on your machines.
- **Runs where your code lives, across machines.** Run one daemon per machine — Linux, macOS, or Windows — and connect its bots to the same Slack workspace. A startup trigger (systemd user unit, launchd, or Windows scheduled task) keeps the daemon alive across logins and restarts.
- **Scheduled checks and recurring loops built in.** One-shot `schedule` entries and cron `loop` rounds run agents on a timetable, keep round history, pause after repeated failures, and post results to the right Slack channel. An agent can also schedule its own next check from inside a conversation.
- **Thread-native multi-bot collaboration.** Several bots can share a channel and a thread: bare messages go to the right bot, `@`-mentions hand work to another bot, every `(thread, bot)` keeps its own resumable session, and agents page through the thread with `agent-relay thread read` — time-bounded reads of at most three messages each.
- **Built for long-running work.** SQLite state with restart recovery, queued turns, a stall watchdog, cancellation and steering, chunked retrying replies with media, and replyable status notices — so a run survives restarts and stuck tools instead of vanishing.

## Supported agents

| Harness                                         | Config value (`bots[].agent`) | Protocol              |
| ----------------------------------------------- | ----------------------------- | --------------------- |
| pi (default)                                    | `pi`                          | RPC                   |
| omp                                             | `omp`                         | ACP (pooled)          |
| Codex (via the `codex-acp` bridge)              | `codex-acp`                   | ACP (pooled)          |
| Grok                                            | `grok`                        | ACP (pooled)          |
| Claude Code (via the `claude-agent-acp` bridge) | `claude-agent-acp`            | ACP (pooled)          |
| OpenCode                                        | `opencode`                    | local HTTP/SSE server |

Each harness must already be installed, logged in, and configured with a working model on your `PATH`. You can also pass an absolute path or a wrapper script; the protocol follows the executable's basename (`grok`, `omp`, `codex-acp`, `claude-agent-acp`, and so on), and unrecognized names are treated as pi RPC. `claude` is accepted as an alias for the Claude worker (default binary `claude-agent-acp`).

## What you need

- [bun](https://bun.sh) 1.1 or newer
- A Slack workspace where you can install a bot — if you do not have one, create it at
  [slack.com/create](https://slack.com/create); you need permission to install apps in that
  workspace (usually owner/admin, or an admin's approval)
- A coding agent harness already installed, logged in, and configured with a working model
  on your PATH — the relay only starts the agent and talks to it. Installing the harness,
  configuring its model provider, and authenticating it are outside agent-relay's scope;
  relay cannot work without a locally configured agent. The default worker is `pi`; the
  supported harness binaries are `pi`, `grok`, `omp`, `codex-acp`, `opencode`, `claude-agent-acp`, and `claude`.

  Install the harness globally with its own package or installer, then check that its binary
  runs from a terminal before starting the relay. For example:

  | Harness  | Agent binary       | Global install                                                                                  |
  | -------- | ------------------ | ----------------------------------------------------------------------------------------------- |
  | pi       | `pi`               | `bun add -g @earendil-works/pi-coding-agent`                                                    |
  | grok     | `grok`             | `curl -fsSL https://x.ai/cli/install.sh \| bash`                                                |
  | omp      | `omp`              | `bun add -g @oh-my-pi/pi-coding-agent`                                                          |
  | opencode | `opencode`         | `curl -fsSL https://opencode.ai/install \| bash`                                                |
  | claude   | `claude-agent-acp` | `bun add -g @anthropic-ai/claude-code`, then `bun add -g @agentclientprotocol/claude-agent-acp` |
  | codex    | `codex-acp`        | `bun add -g @agentclientprotocol/codex-acp`                                                     |

  The claude harness needs both the Claude Code CLI (`claude`) and the ACP bridge
  (`claude-agent-acp`); `codex-acp` bundles its compatible Codex dependency, and Codex
  model/provider settings live in Codex's own `~/.codex/config.toml`. relay itself does not
  install any harness.

### Codex settings for ACP

Codex keeps its own model, provider, and catalog configuration in `~/.codex/config.toml` and
`~/.codex/models.json`; the relay does not read or write those files. `codex-acp` starts each new
session with the `agent-full-access` ACP mode and accepts the relay's automatic permission choice,
so a Codex bot runs unattended like the other pooled harnesses.

On Windows, `pi`'s shell tool needs Git Bash (or a `shellPath` set in pi's settings) so the agent can run commands such as `agent-relay thread read`.

### Claude Code settings for ACP

Claude Code reads `~/.claude/settings.json`. When relay drives it through
`claude-agent-acp`, the bridge auto-approves offered permission options (`allow_always`,
then `allow_once`) so a human never answers a prompt in Slack. The recommended permission
block is still:

```json
{
  "permissions": {
    "defaultMode": "bypassPermissions"
  },
  "skipDangerousModePermissionPrompt": true
}
```

`defaultMode: "bypassPermissions"` starts every tool without a permission prompt, which
keeps unattended Slack turns predictable. Without an explicit `defaultMode`, the bridge
starts sessions in `auto` mode. With a gateway or a non-Claude model, auto mode emits a
classifier warning and, after February 16, 2027, actions that need a check may ask or not
run — so bypass is the reliable choice for relay. A resumed session keeps the permission
mode recorded in its transcript, so start a new session (or reload the conversation)
after changing this setting.

**Security:** with `bypassPermissions`, every tool runs without prompting. Any human in a
Slack channel where the bot is present can trigger those tools. Optionally add
`permissions.deny` entries in the same settings file to block specific tools or patterns.

## Quick Start

### 1. Create the Slack bot

Follow [`docs/slack-bot/create-bot.md`](docs/slack-bot/create-bot.md). It creates a Slack app from the bundled manifest, installs it to your workspace, and gives you the two tokens (`xapp-…` and `xoxb-…`) plus the bot's user id. It also covers creating the default channel and finding its `C…` id.

### 2. Install

```bash
bun add -g github:35iter-cn/agent-relay#v0.1.0
```

Releases are tagged `vX.Y.Z` on GitHub, each with its changelog on the release page; see [`docs/release.md`](docs/release.md). Leave the ref off to install the latest `main`.

### 3. Configure

Create `~/.config/agent-relay/config.json`:

```json
{
  "bots": [
    {
      "name": "pi",
      "appToken": "xapp-…",
      "botToken": "xoxb-…",
      "botUser": "U…",
      "agent": "pi"
    }
  ],
  "groups": [{ "name": "system", "channel": "C…" }]
}
```

- `bots` — one entry per Slack bot; the first entry is the default bot for notices and fallback work. `agent` defaults to `pi` (`pi`, `grok`, `omp`, `codex-acp`, `opencode`, `claude-agent-acp`, or an absolute path/wrapper script). `icon` is accepted only for existing configs and is ignored; progress uses Slack's Agent Sessions status instead of reactions. The app's avatar is configured on the Slack app itself — see [`docs/slack-bot/create-bot.md`](docs/slack-bot/create-bot.md#app-avatar-required).
- `groups` — named Slack channels for notices. By convention `system` receives relay status/error notices and `loop` receives loop-round results; if missing, delivery falls back to the first group.
- `autoUpgrade` — optional boolean, `true` when omitted. Set it to `false` to stop the daemon from [upgrading itself](#upgrading).
- `workdir` — optional directory every worker starts in, `~/code` when omitted. Use an absolute path or one starting with `~/`. Each worker start checks it; when it is missing or not a directory, the worker starts in the OS temp directory and a `workdir-fallback` warning is logged.
- `slackFormat` — optional `"rich_text"` (default) or `"markdown"`. `"rich_text"` uses the relay's AST renderer with explicit `rich_text`/`table` blocks; `"markdown"` sends the agent's Markdown through Slack's `markdown` block.
- Only `bots`, `groups`, `autoUpgrade`, `workdir` and `slackFormat` are accepted at the top level; unknown keys are refused at startup. There is no `allowedUser` key: any human in a channel where the bot is present can message it.

Never commit these tokens.

### 4. Start

```bash
agent-relay service install   # write the startup trigger; rerun on upgrades that ask for it
agent-relay up                # start the daemon
agent-relay status            # check it is running
```

`up` starts the service when a trigger is installed, and runs the daemon directly when there is none. `serve` runs the daemon in the foreground. OS-specific notes (Windows S4U boot task, macOS LaunchDaemon `PATH`, Linux `loginctl enable-linger`) are in [Running as a service](#running-as-a-service).

### 5. Talk to it

Message the bot in a Slack channel. With a single bot in the channel a plain message reaches it; with two or more, `@`-mention the one you want. It answers in the thread and posts status notices you can reply to.

## Features

| Feature                 | What it does                                                                                                                                                                                                                                                                                                           |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Per-thread sessions     | Every `(thread, bot)` pair keeps its own resumable harness session. A conversation idle for 30 minutes starts cold on the next message and rebuilds context from the thread.                                                                                                                                           |
| Multi-bot routing       | One bot in a channel: plain messages reach it. Several bots: `@`-mention the one you want; bots can hand a thread to each other by `@`-mention.                                                                                                                                                                        |
| Queueing                | Turns are queued per conversation; up to 10 workers run in parallel.                                                                                                                                                                                                                                                   |
| Stall watchdog          | A round silent for 10 minutes, or stuck in one tool for 10 minutes, raises a stall notice; use `turn cancel` / `turn restart`, or reply in that notice's thread to start a turn. A conversation turn that keeps making progress runs as long as it needs; a loop round is noticed from 45 minutes and parked at 6 hours. |
| Agent status & stop     | Each bot reports Slack Agent Sessions `processing` / `active` status per thread and wires the native stop button to cancel that thread's work; progress reactions are not used.                                                                                                                                       |
| Cancellation & steering | `turn cancel`, `turn restart` (new turn in the same agent session), and steering a message into a running turn when the harness supports it.                                                                                                                                                                           |
| Reliable replies        | Long replies are chunked and retried; `turn redeliver` re-sends a reply whose delivery failed. Agents can attach local files by writing a Markdown image line with an absolute path.                                                                                                                                    |
| Files in                | Slack attachments (up to 4 files, 20 MB each) are saved for the agent.                                                                                                                                                                                                                                                 |
| Replyable notices       | `notice send` posts a status notice to a group or channel; a reply in a channel-top notice's thread starts a conversation with the bot that posted it.                                                                                                                                                                 |
| Schedules               | `schedule` queues one round for later (`--in 30m`, `--at <iso>`), targeted at the conversation or loop round it was created from.                                                                                                                                                                                      |
| Cron loops              | `loop create <id> --cron "0 9 * * 1-5" --bot <bot>` runs a prompt on a clock in a fresh session each round, keeps history (`round list`), and pauses after three consecutive failures.                                                                                                                                   |
| Souls                   | `soul` manages a library of named identities (voice, stance, how to address people) that can be bound per `(thread, bot)` conversation.                                                                                                                                                                                |
| Restart recovery        | State lives in SQLite; `agent-relay restart` waits for rounds in flight to finish before restarting.                                                                                                                                                                                                                   |

## CLI reference

```text
agent-relay serve | up | down | status
agent-relay service install | uninstall | status
agent-relay restart [status|cancel]
agent-relay turn list | cancel | restart | redeliver
agent-relay delivery retry <turn>
agent-relay schedule [--name ... --in|--at ...] | schedule list | schedule cancel <name>
agent-relay loop create | list | show | update | pause | resume | delete | run
agent-relay round list [--loop <id>]
agent-relay notice send | list | show
agent-relay thread read
agent-relay soul list | show | set | delete | load | unload
agent-relay conversation reload | status
```

Run `agent-relay <command> --help` for each command's actions and flags.

## Running as a service

The startup trigger is a systemd user unit on Linux, a LaunchAgent on macOS, and a scheduled task on Windows.

- **Linux:** enable the user unit at boot without login with `loginctl enable-linger <user>`.
- **macOS:** installing as your user writes a LaunchAgent that starts at login; `sudo agent-relay service install` writes a system LaunchDaemon that runs at boot as the invoking user. A LaunchDaemon gets launchd's minimal `PATH`; if the harness lives in `~/.bun/bin`, `/opt/homebrew/bin` or similar, set `agent` to an absolute path or a wrapper script.
- **Windows:** without administrator rights a logon task is registered; from an elevated terminal a boot task is registered using S4U.

## Upgrading

Before every upgrade, read the target version's [GitHub Release](https://github.com/35iter-cn/agent-relay/releases) notes and its `CHANGELOG.md` section, including any releases you skip over. Then run every step those notes name, in their order.

```bash
# read the target release notes first
bun add -g github:35iter-cn/agent-relay#vX.Y.Z   # any released tag; an older one rolls back
agent-relay service install                      # refresh the startup trigger
# run every other post-install step the notes name
agent-relay restart
agent-relay status
agent-relay --version
```

`service install` writes the startup trigger on a first install and rewrites it on an upgrade. While the daemon runs it leaves the state database alone; the next start migrates it. On macOS and Windows, `agent-relay service install --refresh` keeps a running trigger as it is when the daemon entry is unchanged. If `service install` refuses because a drop-in overrides `ExecStart`, update that drop-in yourself before restarting.

`restart` waits for rounds in flight to finish, then the startup trigger brings the new version up. There is no `update` or `rollback` command. Rolling back does not downgrade the state database schema; restore a backup taken before the upgrade.

### Automatic upgrades

A daemon installed globally from GitHub and run by its startup trigger checks the latest official release at startup and every 6 hours. Prereleases are ignored. When that release is newer than the running version, the daemon waits until no turn is running or queued and the last finished turn has settled; scheduled turns and loops that are not yet due do not hold it back. It then backs up the state database to `~/.config/agent-relay/backups/`, installs the tag, runs the new version's `service install --refresh`, and restarts gracefully. The new version posts an `N1003` notice with both versions to the `system` group.

A failed upgrade is only logged and retried at the next check. If `service install` refuses, for example because of a drop-in, the daemon does not restart. Set `"autoUpgrade": false` in `config.json` to turn automatic upgrades off, including before a rollback.

## FAQ

**Does agent-relay install or configure my coding agent?** No. The relay only starts the agent and talks to it; install, model provider, and login are up to you.

**Which chat platforms are supported?** Slack today (via Socket Mode, so no public URL is needed). The Slack integration boundary is isolated in `src/relay/adapters/slack/`.

**Is it on npm?** Not currently — install from GitHub as shown above.

## Documentation

- [`docs/slack-bot/`](docs/slack-bot/) — create and update the Slack bot.
- [`docs/PRODUCT.md`](docs/PRODUCT.md) · [`docs/DESIGN.md`](docs/DESIGN.md) · [`docs/SECURITY.md`](docs/SECURITY.md) — product, design, and security principles.
- [`AGENTS.md`](AGENTS.md) — for agents changing this repo: how to change, test, and ship it.

## License

[MIT](LICENSE) © 2026 Hao
