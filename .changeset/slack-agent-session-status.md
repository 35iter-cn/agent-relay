---
"agent-relay": minor
---

Replace progress reactions with Slack Agent Sessions status and native stop button.

BREAKING: progress reactions are removed; every Slack bot app must be updated to the Agent View
manifest before upgrading the relay. There is no reaction fallback, and an app that is not on
Agent View will log `agent-status-denied` and show no progress status. For each bot app:

1. Open the app at https://api.slack.com/apps and edit its App Manifest (or call
   `apps.manifest.update` with an app configuration token).
2. Add `features.agent_view` with an `agent_description` (for example
   `"agent-relay Slack agent"`). Keep `features.app_home` with `messages_tab_enabled: true` and
   `messages_tab_read_only_enabled: false`. Switching to `agent_view` is one-way.
3. Add the `assistant:write` bot scope, and subscribe to the `agent_session_stopped` bot event
   (optionally `app_home_opened`). Remove the `reactions:read` / `reactions:write` scopes if no
   other tool uses them.
4. Reinstall the app to the workspace so the new scope is granted, and approve the install in a
   signed-in Slack browser session. Users may need to hard-refresh Slack to see Agent View.
5. Install the new relay release and run `agent-relay restart`. Check that a slow turn shows
   Slack's `Working...` status and stop button, and that the status returns to active after the
   answer.

The full manifest example and update steps are in `docs/slack-bot/create-bot.md`. Agent Sessions
status supports only Slack's generic loading state (`processing` / `active` / `suspended` /
`closed`); custom status text is not available.
