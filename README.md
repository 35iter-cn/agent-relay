# agent-relay

agent-relay puts the coding agents already running on your machines behind Slack. Message a
bot in Slack and the relay runs the agent where your code lives, keeps each thread's conversation
separate, and posts the answer back in the thread. It can also run agents on schedules and loops
and post status notices you can reply to.

## Why agent-relay

- **One Slack workspace for all your local agents.** Give each agent the Slack bot its own
  entry and pick its harness in config: `pi` over RPC, `grok`, `omp`, and `claude` over ACP,
  or `opencode` over its local HTTP/SSE server. You keep the agents and their model setup you
  already use, and talk to them without leaving Slack or moving your code to a hosted service.
- **Runs where your code lives, across machines.** Run one daemon per machine — Linux, macOS, or
  Windows — and connect its bots to the same Slack workspace. Agents stay next to your
  repositories, files, and local tools; the startup trigger keeps the daemon alive across logins
  and restarts. (Slack is the only chat adapter today; the platform boundary is isolated in
  `src/platforms/`.)
- **Scheduled checks and recurring loops built in.** One-shot `schedule` jobs and cron `loop`
  rounds run agents on a timetable, keep round history, pause on repeated failures, and post
  results back to the right Slack channel. An agent can also schedule its own next check from
  inside a conversation.
- **Thread-native multi-bot collaboration.** Several bots can share a channel and a thread:
  bare messages go to the right bot, `@`-mentions hand work to another bot, every `(thread, bot)`
  keeps its own resumable session, and agents can read the thread incrementally with
  `agent-relay thread read`.
- **Built for long-running work.** SQLite state with restart recovery, queued turns, stall and
  budget watchdogs, cancellation and steering, chunked retrying replies with media, and
  replyable status notices — so a run survives restarts and stuck tools instead of vanishing.

## What you need

- [bun](https://bun.sh) 1.1 or newer
- A Slack workspace where you can install a bot — if you do not have one, create it at
  [slack.com/create](https://slack.com/create); you need permission to install apps in that
  workspace (usually owner/admin, or an admin's approval)
- A coding agent harness already installed, logged in, and configured with a working model
  on your PATH — the relay only starts the agent and talks to it. Installing the harness,
  configuring its model provider, and authenticating it are outside agent-relay's scope;
  relay cannot work without a locally configured agent. The default worker is `pi`; the
  supported harness binaries are `pi`, `grok`, `omp`, `opencode`, and `claude-agent-acp`.

  Install the harness globally with its own package or installer, then check that its binary
  runs from a terminal before starting the relay. For example:

  | Harness | Agent binary | Global install |
  | --- | --- | --- |
  | pi | `pi` | `bun add -g @earendil-works/pi-coding-agent` |
  | grok | `grok` | `curl -fsSL https://x.ai/cli/install.sh \| bash` |
  | omp | `omp` | `bun add -g @oh-my-pi/pi-coding-agent` |
  | opencode | `opencode` | `curl -fsSL https://opencode.ai/install \| bash` |
  | claude | `claude-agent-acp` | `bun add -g @anthropic-ai/claude-code`, then `bun add -g @agentclientprotocol/claude-agent-acp` |

  The claude harness needs both the Claude Code CLI (`claude`) and the ACP bridge
  (`claude-agent-acp`). relay itself does not install any harness.

  On Windows, `pi`'s shell tool needs Git Bash (or a `shellPath` set in pi's settings) so
  the agent can run commands such as `agent-relay thread read`.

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

## Get started

### 1. Create the Slack bot

Follow [`docs/slack-bot/create-bot.md`](docs/slack-bot/create-bot.md). It creates a Slack
app from the bundled manifest, installs it to your workspace, and hands you the two tokens
(`xapp-…` and `xoxb-…`) plus the bot's user id. That document also covers creating the
default channel and reading its `C…` channel id for `groups`.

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
  "bots": [
    {
      "name": "pi",
      "icon": "pi",
      "appToken": "xapp-…",
      "botToken": "xoxb-…",
      "botUser": "U…",
      "agent": "pi"
    }
  ],
  "groups": [
    { "name": "system", "channel": "C…" }
  ]
}
```

Only two top-level keys exist: `bots` and `groups`. Unknown keys (including old shapes such as
`slack`, `relay`, `allowedUser`, `worker`, `defaultGroup`, `listen`, or `emoji`) are refused at
startup rather than ignored.

**`bots`** — a non-empty array, one object per Slack bot. Array order matters: the first entry is
the default bot used for notices and fallback work.

- `name` — required. The bot id used by `agent-relay --bot`, prompts, logs, and session keys.
  Lowercase letters, digits, and `-`, starting with a letter, at most 16 characters
  (`^[a-z][a-z0-9-]{0,15}$`); unique across the array.
- `appToken` — required. The Slack app-level token (`xapp-…`) with `connections:write` used for
  Socket Mode; from *Basic Information → App-Level Tokens*.
- `botToken` — required. The Slack bot token (`xoxb-…`) used for replies, history, files, and
  reactions; from *Install App*.
- `botUser` — required. The bot's Slack user id (`U…`) from `auth.test`'s `user_id`, not the id
  of the person who installed the app.
- `agent` — optional, defaults to `pi`. The coding agent CLI this bot runs: `pi`, `grok`, `omp`,
  `opencode`, or `claude-agent-acp`, or an absolute path/wrapper script. It must already be
  installed, logged in, configured with a working model, and on `PATH` (see *What you need*).
- `icon` — optional in config (falls back to `thinking_face` if omitted or rejected). The name
  of a custom emoji in your Slack workspace (colons around the name are optional and stripped).
  The relay uses it as this bot's progress-reaction emoji; the same name/image is the bot's
  avatar/icon in Slack. For a finished new-bot setup, still create the workspace emoji and set
  the app image, then put that emoji name here — see
  [`docs/slack-bot/create-bot.md`](docs/slack-bot/create-bot.md#avatar-and-custom-emoji-required).

**`groups`** — a non-empty array of `{ name, channel }` objects. Array order matters: the first
group is the default destination for notices and fallback output.

- `name` — required. Lowercase group name (`^[a-z][a-z0-9-]{0,15}$`; e.g. `system`, `loop`);
  unique. The names `system` and `loop` have conventional roles: relay status/error notices use
  `system`, loop-round results use `loop`; if a named group is absent, delivery falls back to
  the first group and logs a warning.
- `channel` — required. Slack channel id (`C…` public channel, `G…` private channel/group, or
  `D…` DM) matching `^[CGD][A-Z0-9]{6,}$`. Private channels require inviting the bot.

There is no `allowedUser` key: any human Slack user in a channel where the bot is present can
message it with the same logic. Unconfigured bots are ignored; configured bots can hand a thread
to each other by `@`-mention. There is also no time-zone key; timestamps use the machine's local
time zone.

Never commit these tokens; they stay in this file and your password manager.

### 4. Start

```bash
agent-relay service install   # install the startup trigger (once)
agent-relay up                # start the daemon
```

`up` starts the service when a trigger is installed, and runs the daemon directly when there
is none. `serve` runs it in the foreground. `status` tells you whether it is running.

The trigger is a systemd user unit on Linux, a LaunchAgent on macOS, and a scheduled task on
Windows. On Windows, installing without administrator rights registers a logon task that starts
with an interactive login; installing from an elevated terminal registers a boot task as you (the
dynamically resolved current user, no hardcoded account) using S4U, so it starts at boot without
storing your password and works over SSH-only sessions. Either task runs a small wrapper script
(`agent-relay-task.cmd` next to `config.json`) that starts the daemon again when it exits for a
restart; a task installed by an older version lacks it, so run `agent-relay service install`
again after upgrading. S4U tasks have the user's local profile
(including `USERPROFILE`) and outbound network access, but no Windows network credentials for
remote authenticated resources. On macOS, installing as your user writes a LaunchAgent that
starts at login; installing with `sudo` writes a system LaunchDaemon under
`/Library/LaunchDaemons` that runs at boot as the invoking user (`$SUDO_USER`, never root).
FileVault still keeps the data volume locked until the first unlock, and a login keychain stays
locked before login, so credentials stored there are unavailable until then. A LaunchDaemon also
gets launchd's minimal `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`); if the harness lives in
`~/.bun/bin`, `~/.volta/bin`, `/opt/homebrew/bin` or similar, set `agent` to an absolute path or a
wrapper script that exports `PATH` before `exec`. Linux systemd user units can be enabled at boot
without login with `loginctl enable-linger <user>`.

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