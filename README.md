# agent-relay

agent-relay is a daemon that connects Slack to your coding agents. You message a bot in
Slack, it runs the agent (`pi`, `grok`, `omp`, `opencode`, or `claude-code-acp`) and posts
the answer back in the thread. It can also run agents on a schedule and post status
notices you can reply to.

## What you need

- [bun](https://bun.sh) 1.1 or newer
- A Slack workspace where you can install a bot — if you do not have one, create it at
  [slack.com/create](https://slack.com/create); you need permission to install apps in that
  workspace (usually owner/admin, or an admin's approval)
- A coding agent harness already installed, logged in, and configured with a working model
  on your PATH — the relay only starts the agent and talks to it. Installing the harness,
  configuring its model provider, and authenticating it are outside agent-relay's scope;
  relay cannot work without a locally configured agent. The default worker is `pi`; the
  supported harness binaries are `pi`, `grok`, `omp`, `opencode`, and `claude-code-acp`.
  For example, if you plan to use `pi`, install and configure it first and check that `pi`
  runs from a terminal before starting the relay.

  On Windows, `pi`'s shell tool needs Git Bash (or a `shellPath` set in pi's settings) so
  the agent can run commands such as `agent-relay thread read`.

## Get started

### 1. Create the Slack bot

Follow [`docs/slack-bot/create-bot.md`](docs/slack-bot/create-bot.md). It creates a Slack
app from the bundled manifest, installs it to your workspace, and hands you the two tokens
(`xapp-…` and `xoxb-…`) plus the bot's user id. That document also covers creating the
default channel and reading its `C…` channel id for `slack.groups`.

### 2. Install

```bash
bun add -g github:35iter-cn/agent-relay#<commit-sha>
```

There are no tags or releases — the commit sha is the version. Name the sha you want; leave
the ref off to install the latest `main`.

### 3. Configure

Create `~/.config/agent-relay/config.json`:

```json
{
  "slack": {
    "bots": {
      "pi": {
        "appToken": "xapp-…",
        "botToken": "xoxb-…",
        "botUser": "U…",
        "worker": { "bin": "pi" }
      }
    },
    "groups": { "system": "C…" },
    "allowedUser": "U…"
  }
}
```

- `bots.<id>` — one entry per bot. `appToken` and `botToken` come from the Slack app,
  `botUser` is the bot's user id. `worker.bin` is the agent binary that bot runs (`pi`,
  `grok`, `omp`, `opencode`, `claude-code-acp`) and must already be configured and on
  PATH; it defaults to `pi`. Add more entries for more bots. Optional `emoji` names a
  custom emoji for progress reactions (defaults to `thinking_face`).
- `groups.system` — required `C…` channel id for the default group. The relay posts
  notices and defaults scheduled/loop output to this channel; other named groups go in
  the same `groups` object, and `defaultGroup` can select one other than `system`.
- `allowedUser` — required Slack user id whose messages the daemon accepts. Only that
  user can talk to the bots.

Never commit these tokens; they stay in this file and your password manager.

### 4. Start

```bash
agent-relay service install   # install the startup trigger (once)
agent-relay up                # start the daemon
```

`up` starts the service when a trigger is installed, and runs the daemon directly when there
is none. `serve` runs it in the foreground. `status` tells you whether it is running.

The trigger is a systemd user unit on Linux, a LaunchAgent on macOS, and a logon scheduled
task on Windows. On Windows the task starts when that user has an interactive logon; on a
machine reached only over SSH, run `agent-relay serve` in the foreground (or from a logon
session) instead of relying on `up`.

### 5. Talk to it

Message the bot in a Slack channel. With a single bot in the channel a plain message reaches
it; with two or more, `@`-mention the one you want. It answers in the thread and posts status
notices you can reply to.

## Upgrading

```bash
bun add -g github:35iter-cn/agent-relay#<new-commit-sha>
agent-relay restart
```

`restart` waits for the rounds in flight to finish, then the startup trigger pulls the new
version back up. There is no `update` or `rollback` command.

## Going deeper

- [`docs/slack-bot/`](docs/slack-bot/) — create and update the Slack bot.
- [`AGENTS.md`](AGENTS.md) — for agents changing this repo: where the code lives, and how to
  change, test, and ship it.