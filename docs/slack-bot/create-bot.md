# Create a Slack bot for agent-relay

Default App Manifest: [`manifest.template.json`](./manifest.template.json).
Copy it, rename `display_information` / `features.bot_user.display_name`, then create the app from
that JSON with the app manifest API below.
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
- **Channel.** Create a channel in Slack (the `+` next to _Channels_ → _Create a channel_).
  For the first smoke test, use a dedicated **public** channel containing only this bot;
  private channels also work, but need a manual invite of the bot. Get the channel's `C…`
  id from the Slack web URL (`.../client/<team-id>/<channel-id>`) or with the bot token
  after step 3:

  ```bash
  curl -s -H "Authorization: Bearer $BOT_TOKEN" \
    "https://slack.com/api/conversations.list?types=public_channel,private_channel&limit=200"
  ```

  (private channels appear only after the bot has been invited). Put the id in
  `groups` in step 5 below (first entry is the default group used for relay notices).

## Why these scopes

| Scope                                                                 | Why the relay needs it                                                                                                            |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `app_mentions:read`                                                   | `@bot` wake events                                                                                                                |
| `channels:history` / `groups:history` / `im:history` / `mpim:history` | thread reads and history                                                                                                          |
| `channels:read` / `groups:read` / `im:read` / `mpim:read`             | channel metadata / membership                                                                                                     |
| `channels:join`                                                       | bot can call `conversations.join` on **public** channels without a human “Add them” click. Private channels still need an invite. |
| `chat:write` / `chat:write.public`                                    | replies, notices and agent-session status (`agents.sessions.setStatus`)                                                          |
| `assistant:write`                                                     | Agent View / Agent Sessions; added by enabling the agent feature in the app manifest                                             |
| `files:read` / `files:write`                                          | download / upload attachments                                                                                                     |
| `team:read` / `users:read`                                            | workspace / user labels for thread identity                                                                                       |
| Socket Mode (`connections:write` is granted with the app token)       | inbound events without a public HTTP URL                                                                                          |

Event subscriptions in the template match what `src/adapters/slack/` listens for. Keep `socket_mode_enabled: true`.

## Direct messages

The manifest template enables the DM composer with `features.app_home`:

```json
"features": {
  "app_home": {
    "home_tab_enabled": false,
    "messages_tab_enabled": true,
    "messages_tab_read_only_enabled": false
  }
}
```

`messages_tab_enabled` turns on the Messages tab and `messages_tab_read_only_enabled: false` lets
users type to the app there. With `im:history` / `im:read` scopes, `chat:write`, and the
`message.im` subscription (all already in the template), a newly created and installed app can be
DM'd immediately without visiting _Features → App Home_. If an existing app was created without
these fields, add them to its manifest; without `messages_tab_read_only_enabled: false` the client
disables the DM composer ("sending messages to this app is turned off").

## Steps

1. **Manifest.** Copy `manifest.template.json`. Set `display_information.name`, `description`,
   `background_color`, and `features.bot_user.display_name` to the bot id (`<id>`, matching
   `^[a-z][a-z0-9-]{0,15}$`, for example `my-bot`). Keep `features.app_home` as shipped so
   direct messages work immediately after install.
2. **Create the app (manifest API).** Obtain an app configuration token on
   [api.slack.com/apps](https://api.slack.com/apps) under _Your App Configuration Tokens_
   (`Generate Token`, pick the workspace). No API creates the first configuration token, so this
   one step needs a signed-in Slack browser session. The access token (`xoxe.xoxp-…`) expires
   after 12 hours; keep its refresh token and rotate with `tooling.tokens.rotate` (persist the new
   refresh token each time). Then validate and create:

   ```bash
   curl -s -H "Authorization: Bearer $SLACK_CONFIG_TOKEN" \
     --data-urlencode "manifest@manifest.json" \
     https://slack.com/api/apps.manifest.validate

   curl -s -H "Authorization: Bearer $SLACK_CONFIG_TOKEN" \
     -d generate_app_token=true \
     --data-urlencode "manifest@manifest.json" \
     https://slack.com/api/apps.manifest.create
   ```

   `apps.manifest.create` returns `app_id`, the app credentials (`client_id`, `client_secret`,
   `signing_secret`), `oauth_authorize_url`, and — because of `generate_app_token=true` —
   `app_token` (the `xapp-…` Socket Mode token). Calls made with a configuration token are
   rate-limited to about one app manifest request per minute.

3. **Install the app and obtain the bot token.** The manifest call does not return the bot token.
   Open `oauth_authorize_url` in a signed-in Slack browser session and approve the install. Slack
   redirects to a URL listed in `oauth_config.redirect_urls`; extract the OAuth `code` from that
   redirect's `?code=` query parameter (the template uses `https://localhost/`). Then exchange
   it — pass secrets from environment variables (not literal `-d client_secret=…` on the
   command line) so they do not land in shell history:

   ```bash
   curl -s https://slack.com/api/oauth.v2.access \
     --data-urlencode "client_id=${SLACK_CLIENT_ID}" \
     --data-urlencode "client_secret=${SLACK_CLIENT_SECRET}" \
     --data-urlencode "code=${SLACK_OAUTH_CODE}" \
     --data-urlencode "redirect_uri=${SLACK_REDIRECT_URI}"
   ```

   `redirect_uri` must exactly match one URL in `oauth_config.redirect_urls` (including scheme,
   host, path, and trailing slash). The template registers `https://localhost/`; to capture on a
   different URL, edit `oauth_config.redirect_urls` in the copied manifest before
   `apps.manifest.create`, or update an existing app with `apps.manifest.update` and reinstall.
   The response `access_token` is the bot token (`xoxb-…`). The app-level token (`xapp-…`) is
   already returned as `app_token` by step 2 when `generate_app_token=true`. Installing the app
   always requires a signed-in browser approval; after that, all relay setup runs from the APIs
   above.

4. **Ids.** Call `auth.test` with the bot token; record `user_id` (the bot user `U…`) and, if
   present, `bot_id` (`B…`). Put that `user_id` in `botUser` — it is not the id of the person who
   installed the app. Both mention shapes wake the bot.
5. **Config (local only).** Create `~/.config/agent-relay/config.json`
   (`%USERPROFILE%\.config\agent-relay\config.json` on Windows) with the bot entry and at least
   one group:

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
     "groups": [{ "name": "system", "channel": "C…" }]
   }
   ```

   `bots` is an array; `name` is the bot id (same pattern as above), `icon` is optional in config
   (the workspace custom emoji name from step 7; if omitted or rejected, relay falls back to
   `thinking_face`), and `agent` is optional (default `pi`). For a finished new-bot setup, still
   complete step 7 and set `icon` to that emoji name — see _Avatar and custom emoji_. `groups` is
   an array; the first group is the default channel for notices, and a group named `system` is the
   conventional destination for relay status notices (add a `loop` group for loop-round output).
   There is no `allowedUser` key: any human user in a channel where the bot is present can talk to
   it. If you are adding this bot to an existing config, append to both arrays. Store the same
   secrets in your password manager. Never commit them.

6. **Add the bot to the channel.** For a public channel, join it with the bot token (needs
   `channels:join` from the template):

   ```bash
   curl -s -H "Authorization: Bearer $BOT_TOKEN" \
     -d channel=<channel-id> https://slack.com/api/conversations.join
   ```

   For a private channel, a member must invite the bot to the channel (`channels:join` does not
   apply to private channels).

7. **Avatar and custom emoji (required).** Do not consider a new bot complete until both the app
   avatar and the workspace custom emoji are configured. Follow
   [Avatar and custom emoji](#avatar-and-custom-emoji-required) below.
8. **Start or restart.** On a fresh host run `agent-relay service install`, then
   `agent-relay up` (or `agent-relay serve` in the foreground). If a daemon is already running,
   `agent-relay restart` — it exits 75 and the trigger pulls it back. The log should show
   `socket-hello <id>` for every configured bot. Install as an administrator/elevated user to
   register a boot trigger (Windows S4U boot task; macOS `sudo` LaunchDaemon); without privilege
   the trigger starts at login. See the README start section for boot-time limitations.
9. **Smoke.** In a channel where only this bot is present, a bare message should wake it; with two
   or more bots present, `@` is required.

## Avatar and custom emoji (required)

Every new bot needs **two separate things**, both of which are required:

- an **app avatar** set on the Slack app itself via `apps.icon.set`;
- a **workspace custom emoji** named for the bot, referenced by `bots[].icon` in `config.json`.

The app manifest cannot set the avatar: `display_information` has no icon field, and an app
created from a manifest gets a random default Slack icon. The bot token cannot create a workspace
custom emoji either; that needs a workspace admin session or admin API.

Use the checked-in assets for the existing bots (each ships both files below), or add a matching
pair for a new bot:

- `docs/slack-bot/assets/<id>.png` — 128×128 RGBA PNG with a transparent rounded background, for
  the workspace custom emoji.
- `docs/slack-bot/assets/<id>-avatar.png` — square 1024×1024 PNG (Slack accepts 512×512 to
  2000×2000), for the app icon.

Do not upload the 128×128 emoji image as the app icon; Slack rejects it as too small.

1. **Set the app avatar.** After creating the app, call `apps.icon.set` with the app
   configuration token:

   ```bash
   curl -s -H "Authorization: Bearer $SLACK_CONFIG_TOKEN" \
     -F app_id=<app-id> \
     -F file=@docs/slack-bot/assets/<id>-avatar.png \
     https://slack.com/api/apps.icon.set
   ```

   Confirm with `bots.info` (bot token) that `bot.icons` contains non-default image URLs.

2. **Create the workspace custom emoji.** Slack has no app API for adding custom emoji on
   non-Enterprise workspaces (`admin.emoji.add` requires Enterprise Grid with
   `admin.teams:write`, and `emoji.add` accepts only a web session token). Use a signed-in
   workspace admin browser session to add an emoji named exactly `<id>` with
   `docs/slack-bot/assets/<id>.png` (`/customize/emoji`), or call `admin.emoji.add` on Enterprise
   Grid. Confirm the emoji appears in the workspace custom emoji list.
3. **Record it in config (optional).** `bots[].icon` is accepted for existing configs but is no
   longer used for progress; Agent Sessions status replaced the progress reaction.

## Updating an existing app

The current relay uses Slack's Agent Sessions status API
(`agents.sessions.setStatus`) and the native stop button (`agent_session_stopped`). Every bot
app must be on the Agent View manifest; there is no reaction fallback.

If an older install is missing a scope (for example `channels:join`), the Agent View feature or
the `features.app_home` DM settings:

1. Update the app’s manifest via `apps.manifest.update` to match `manifest.template.json`. In
   particular, add `features.agent_view` with an `agent_description`, keep
   `features.app_home` with the Messages tab enabled, add the `assistant:write` bot scope, and
   add `agent_session_stopped` (and `app_home_opened`) to `event_subscriptions.bot_events`:

   ```bash
   curl -s -H "Authorization: Bearer $SLACK_CONFIG_TOKEN" \
     -d app_id=<app-id> \
     --data-urlencode "manifest@manifest.json" \
     https://slack.com/api/apps.manifest.update
   ```

   Switching an existing app to `agent_view` is one-way; Slack cannot revert it to the old
   Assistant view. Users may need to hard-refresh Slack to see the updated Agent experience.
2. Reinstall every existing bot app to the workspace so scope changes are granted. `apps.manifest.update`
   alone does not re-grant scopes: open `https://api.slack.com/apps/<app-id>/install-on-team`,
   click Reinstall to the workspace, and approve the OAuth prompt in a signed-in Slack browser
   session (or open the app's `oauth_authorize_url` again; exchange the new `code` as in step 3
   only if you enabled token rotation and need a fresh bot token). With `token_rotation_enabled:
   false` the bot token does not rotate.
3. Confirm with `auth.test` (its `x-oauth-scopes` header includes `assistant:write`),
   `conversations.join` on a public test channel, and a slow turn in a thread: the bot's status
   should show Slack's `Working...` and a stop button while running, then return to active when
   it answers.

## Out of scope here

- Harness installation, login, model configuration, and PATH (`pi` / `grok` / `omp` / `codex-acp` / `opencode` /
  `claude-agent-acp`) — this is a prerequisite, not something the relay sets up; see the
  [README prerequisite](../../README.md#what-you-need). On Windows, `pi`'s shell tool also needs Git
  Bash (`shellPath` in pi's settings), or `pi` can answer but cannot run commands such as
  `agent-relay thread read`.
- The avatar and custom emoji themselves are required and covered in _Avatar and custom emoji_ above; their source PNGs live in `docs/slack-bot/assets/`. Do not commit workspace-specific asset pipelines that embed account ids.
