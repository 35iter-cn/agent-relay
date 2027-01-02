---
"agent-relay": minor
---

Replace progress reactions with Slack Agent Sessions status and the native stop button. Each bot reports thread-level `processing` / `active` status through `agents.sessions.setStatus`, aggregates concurrent turns per thread, and refreshes `processing` before Slack's one-hour timeout; `agent_session_stopped` cancels unfinished turns for that bot/channel/thread, and auto-wake/synthetic turns report status through the same path. `bots[].icon` is accepted for existing configs but no longer drives progress; there is no reaction fallback.

BREAKING: progress reactions are removed; every Slack bot app must be updated to the Agent View manifest and reinstalled to the workspace before upgrading the relay. Updating only the manifest is not enough: `apps.manifest.update` does not grant new scopes to an existing installation. For each bot app:

1. Export the existing manifest (`apps.manifest.export`) or start from `docs/slack-bot/manifest.template.json`, then update it with `apps.manifest.update` using an app configuration token:
   - add `features.agent_view` with an `agent_description` (for example `"agent-relay Slack agent"`);
   - keep `features.app_home` with `messages_tab_enabled: true` and `messages_tab_read_only_enabled: false` (`agent_tasks_enabled: false` as in the template);
   - add the `assistant:write` bot scope;
   - subscribe to the `agent_session_stopped` bot event (optionally `app_home_opened`);
   - remove `reactions:read` and `reactions:write` if no other tool uses them.
   Switching an existing app to `agent_view` is one-way.
2. Reinstall every existing bot app to the workspace so the new scope is granted: open `https://api.slack.com/apps/<app-id>/install-on-team`, click **Reinstall to <workspace>**, and approve the OAuth prompt in a signed-in Slack browser session. Without this reinstall `auth.test`'s `x-oauth-scopes` header lacks `assistant:write`, the app remains a regular Slack app rather than an Agent, `agents.sessions.setStatus` logs `agent-status-denied`, and no `Working...` status or stop button appears. When `token_rotation_enabled` is false (the template default), reinstall does not rotate the bot token and `config.json` needs no token edit; if token rotation is enabled, update the bot token after reinstalling.
3. Install the new relay release and run `agent-relay restart`; confirm `agent-relay --version` reports the new release.
4. Smoke test a slow turn: the bot shows Slack's `Working...` while running and the native stop button when `agent_session_stopped` is subscribed; the status returns to active after the answer, and no progress reaction appears or is left behind. Users may need to hard-refresh Slack to see Agent View.

The full manifest example and update steps are in `docs/slack-bot/create-bot.md`. Agent Sessions status supports only Slack's generic loading state (`processing` / `active` / `suspended` / `closed`); custom status text is not available.
