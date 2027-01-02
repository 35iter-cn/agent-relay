---
"agent-relay": minor
---

Add Codex as a pooled ACP harness: a bot with `agent` set to `codex-acp` (or an absolute path/wrapper whose basename starts with `codex`) runs `codex-acp` over the shared ACP pool with session new/load/close, native `_session/steering`, terminal-only delivery, and initial `agent-full-access` session mode. Existing `~/.codex` model/provider configuration (`config.toml` and `models.json`) is used as-is; relay does not install or configure the Codex runtime.

Setup: install the adapter globally (for example `bun add -g @agentclientprotocol/codex-acp`; the package brings a compatible Codex dependency), verify `codex-acp --version`, configure the Codex provider/model in `~/.codex/config.toml`, and add a bot with `agent: "codex-acp"` plus its Slack app/avatar/emoji as described in `docs/slack-bot/create-bot.md`. Codex sessions start in `agent-full-access` ACP mode and relay auto-approves offered permission choices, so only enable this bot where unrestricted tool access is intended. Codex bot assets (`docs/slack-bot/assets/codex.png`, `codex-avatar.png`) are included.
