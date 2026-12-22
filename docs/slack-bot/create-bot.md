# Create a Slack bot for agent-relay

Default App Manifest: [`manifest.template.json`](./manifest.template.json).
Copy it, rename `display_information` / `bot_user.display_name`, then create the app from that JSON.
Do not put tokens, workspace names, channel ids, or host paths in this repository.

Prerequisite: the coding agent this bot will run (default `pi`) must already be installed,
logged in, and configured with a working model on the relay host — see
[`README.md`](../../README.md#what-you-need). agent-relay does not install or configure the
agent; a missing or unconfigured harness will not answer.

## Workspace and channel

agent-relay does not create Slack workspaces or channels for you; prepare them first.

- **Workspace.** If you do not have one, create one at
  [slack.com/create](https://slack.com/create). Your Slack account must be able to install
  apps in that workspace (owner/admin, or an admin must approve the app). Install the app
  to this workspace in step 3 below.
- **Channel.** Create a channel in Slack (the `+` next to *Channels* → *Create a channel*).
  For the first smoke test, use a dedicated **public** channel containing only this bot;
  private channels also work, but need a manual invite of the bot. Get the channel's `C…`
  id from the Slack web URL (`.../client/<team-id>/<channel-id>`) or with the bot token
  after step 3:

  ```bash
  curl -s -H "Authorization: Bearer $BOT_TOKEN" \
    "https://slack.com/api/conversations.list?types=public_channel,private_channel&limit=200"
  ```

  (private channels appear only after the bot has been invited). Put the id in
  `groups` in step 6 below (first entry is the default group used for relay notices).

## Why these scopes

| Scope | Why the relay needs it |
| --- | --- |
| `app_mentions:read` | `@bot` wake events |
| `channels:history` / `groups:history` / `im:history` / `mpim:history` | thread reads and history |
| `channels:read` / `groups:read` / `im:read` / `mpim:read` | channel metadata / membership |
| `channels:join` | bot can call `conversations.join` on **public** channels without a human “Add them” click. Private channels still need an invite. |
| `chat:write` / `chat:write.public` | replies and notices |
| `files:read` / `files:write` | download / upload attachments |
| `reactions:read` / `reactions:write` | progress reactions |
| `team:read` / `users:read` | workspace / user labels for thread identity |
| Socket Mode (`connections:write` is granted with the app token) | inbound events without a public HTTP URL |

Event subscriptions in the template match what `src/platforms/slack.mjs` listens for. Keep `socket_mode_enabled: true`.

## Direct messages

The relay wakes a bot for DM events (`message.im`, already in the template's subscriptions). Scopes
alone do not make a DM possible: in *Features → App Home* turn on the Messages tab **and** check
*Allow users to send Slash commands and messages from the messages tab*. Without that check the client
disables the DM composer ("sending messages to this app is turned off") even with `im:history`
granted. The setting is UI-only — it is not in the manifest. Desktop clients cache it: quit and reopen
the client after changing it.

## Steps

1. **Manifest.** Copy `manifest.template.json`. Set `name`, `description`, `background_color`, and `bot_user.display_name` to the bot id you will use in `config.json` (e.g. `omp`, `opencode`). The bot id must match `^[a-z][a-z0-9-]{0,15}$` (for example `relay-test`).
2. **Create the app.** [api.slack.com/apps](https://api.slack.com/apps) → *Create New App* → *From an app manifest* → paste the JSON → create.
3. **Install.** *Install to Workspace*. Copy the **Bot User OAuth Token** (`xoxb-…`).
4. **Socket Mode.** *Socket Mode* is already on in the template. *Basic Information* → *App-Level Tokens* → generate a token with `connections:write` (`xapp-…`).
5. **Ids.** Call `auth.test` with the bot token; record `user_id` (the bot user `U…`) and, if present, `bot_id` (`B…`). Put that `user_id` in `botUser` — it is not the id of the person who installed the app. Both mention shapes wake the bot.
6. **Config (local only).** Create `~/.config/agent-relay/config.json` (`%USERPROFILE%\.config\agent-relay\config.json` on Windows) with the bot entry and at least one group:

   ```json
   {
     "bots": [
       {
         "name": "<id>",
         "icon": "<id>",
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

   `bots` is an array; `name` is the bot id (same pattern as above), `icon` is optional (the workspace custom emoji name — see *Icon and custom emoji*), and `agent` is optional (default `pi`). `groups` is an array; the first group is the default channel for notices, and a group named `system` is the conventional destination for relay status notices (add a `loop` group for loop-round output). There is no `allowedUser` key: any human user in a channel where the bot is present can talk to it. If you are adding this bot to an existing config, append to both arrays. Store the same secrets in your password manager. Never commit them.
7. **Add the bot to the channel.** For a public channel the bot is not in yet, either:
   - post `@bot` and confirm Slackbot’s “Add them”, or
   - `conversations.join` with the bot token (needs `channels:join` from the template):

     ```bash
     curl -s -H "Authorization: Bearer $BOT_TOKEN" \
       -d channel=<channel-id> https://slack.com/api/conversations.join
     ```

   For a private channel, invite the bot from the channel’s member list / *Add people* (the
   `channels:join` scope does not apply to private channels).
8. **Start or restart.** On a fresh host run `agent-relay service install` once, then `agent-relay up` (or `agent-relay serve` in the foreground). If a daemon is already running, `agent-relay restart` — it exits 75 and the trigger pulls it back. The log should show `socket-hello <id>` for every configured bot. Install as an administrator/elevated user to register a boot trigger (Windows S4U boot task; macOS `sudo` LaunchDaemon); without privilege the trigger starts at login. See the README start section for boot-time limitations.
9. **Smoke.** In a channel where only this bot is present, a bare message should wake it; with two or more bots present, `@` is required. See `docs/uat-multi-bot.md`.

## Icon and custom emoji

`icon` is the bot's identity in Slack: its avatar and its per-bot progress reaction. The relay
only stores the **name** of a Slack workspace custom emoji; creating that emoji and uploading the
avatar are workspace provisioning steps done by a workspace admin (the bot token and manifest do
not include workspace emoji administration scopes).

1. **Choose the image.** Keep a canonical 128×128 RGBA PNG with a transparent rounded background
   at `docs/slack-bot/assets/<bot>.png` if you contribute bot assets (the existing bots' icons
   live there); your own bot can use any image.
2. **Create the workspace custom emoji.** In Slack open workspace settings → *Settings &
   administration → Customize → Emoji* (or visit `/customize/emoji` in the workspace), add a
   custom emoji named for the bot (e.g. `relay-test`, the same as the bot's `name`) and upload the
   image. This is a workspace-level setting shared by everyone in the workspace; an emoji name
   must be unique in the workspace. It cannot be created with the bot token — use a logged-in
   workspace admin session/UI (or an admin API call such as `admin.emoji.add`/`emoji.add` with
   admin rights).
3. **Set the avatar (recommended).** Upload the same image as the Slack app's icon: in
   [api.slack.com/apps](https://api.slack.com/apps) → your app → *Basic Information* → *Edit
   image*, or `apps.icon.set` with the app configuration token. The avatar and custom emoji
   then match.
4. **Record the name in config.** Set `bots[].icon` to the workspace emoji name (without or with
   surrounding colons; colons are stripped), e.g. `"icon": "relay-test"`. When a turn starts the
   relay calls `reactions.add` with that name. If `icon` is omitted, or Slack rejects the emoji
   (missing/renamed in the workspace), the relay logs a warning (`emoji-fallback`) and uses
   `thinking_face` instead.

## Updating an existing app

If an older install is missing a scope (for example `channels:join`):

1. Edit the app’s manifest (or *OAuth & Permissions* → Bot Token Scopes) to match `manifest.template.json`.
2. Reinstall to the workspace so the new scopes are granted.
3. Confirm with `auth.test` and a `conversations.join` on a public test channel.

## Out of scope here

- Harness installation, login, model configuration, and PATH (`pi` / `grok` / `omp` / `opencode` /
  `claude-agent-acp`) — this is a prerequisite, not something the relay sets up; see the
  [README prerequisite](../../README.md#what-you-need). On Windows, `pi`'s shell tool also needs Git
  Bash (`shellPath` in pi's settings), or `pi` can answer but cannot run commands such as
  `agent-relay thread read`.
- Avatars and custom emoji are provisioned per *Icon and custom emoji* above; the source PNGs live in `docs/slack-bot/assets/`. Do not commit workspace-specific asset pipelines that embed account ids.
