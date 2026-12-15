# Create a Slack bot for agent-relay

Default App Manifest: [`manifest.template.json`](./manifest.template.json).
Copy it, rename `display_information` / `bot_user.display_name`, then create the app from that JSON.
Do not put tokens, workspace names, channel ids, or host paths in this repository.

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

1. **Manifest.** Copy `manifest.template.json`. Set `name`, `description`, `background_color`, and `bot_user.display_name` to the bot id you will use in `config.json` (e.g. `omp`, `opencode`).
2. **Create the app.** [api.slack.com/apps](https://api.slack.com/apps) → *Create New App* → *From an app manifest* → paste the JSON → create.
3. **Install.** *Install to Workspace*. Copy the **Bot User OAuth Token** (`xoxb-…`).
4. **Socket Mode.** *Socket Mode* is already on in the template. *Basic Information* → *App-Level Tokens* → generate a token with `connections:write` (`xapp-…`).
5. **Ids.** Call `auth.test` with the bot token; record `user_id` (bot user `U…`) and, if present, `bot_id` (`B…`). Both mention shapes wake the bot.
6. **Config (local only).** Under `~/.config/agent-relay/config.json` → `slack.bots.<id>`:

   ```json
   "<id>": {
     "appToken": "xapp-…",
     "botToken": "xoxb-…",
     "botUser": "U…",
     "worker": { "bin": "<harness>" }
   }
   ```

   Store the same secrets in your password manager. Never commit them.
7. **Channel.** For a public channel the bot is not in yet, either:
   - post `@bot` and confirm Slackbot’s “Add them”, or
   - `conversations.join` with the bot token (needs `channels:join` from the template).
8. **Restart.** `agent-relay restart` — the daemon exits 75 and the trigger pulls it back. The log should show `socket-hello <id>` for every configured bot.
9. **Smoke.** In a channel where only this bot is present, a bare message should wake it; with two or more bots present, `@` is required. See `docs/uat-multi-bot.md`.

## Icon and custom emoji

Every bot gets an avatar and a matching custom emoji; both are part of provisioning, not optional.

1. **Choose the icon.** Keep the canonical source as a 128×128 RGBA PNG with a transparent rounded
   background at `docs/slack-bot/assets/<bot>.png`. The existing bots' icons live in that directory.
2. **Set the avatar** from it (Slack app UI → *Basic Information* → *Edit image*, or `apps.icon.set`).
3. **Create the custom emoji** from the same image: workspace `/customize/emoji` → add an emoji named
   `<bot>`. Upload through the logged-in page session (`emoji.add`); the relay cookies in `config.json`
   are not sufficient for this.
4. **Record it.** Put the emoji name in `config.json` → `slack.bots.<id>.emoji` so reactions use it.

## Updating an existing app

If an older install is missing a scope (for example `channels:join`):

1. Edit the app’s manifest (or *OAuth & Permissions* → Bot Token Scopes) to match `manifest.template.json`.
2. Reinstall to the workspace so the new scopes are granted.
3. Confirm with `auth.test` and a `conversations.join` on a public test channel.

## Out of scope here

- Harness install (`pi` / `grok` / `omp` / `opencode`) and PATH — see the README deploy section and your systemd user environment.
- Avatars and custom emoji are provisioned per *Icon and custom emoji* above; the source PNGs live in `docs/slack-bot/assets/`. Do not commit workspace-specific asset pipelines that embed account ids.
