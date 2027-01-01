---
"agent-relay": minor
---

Add Codex as a pooled ACP harness: a bot with `agent` set to `codex-acp` (or an absolute path/wrapper whose basename starts with `codex`) runs `codex-acp` over the shared ACP pool with session new/load/close, native `_session/steering`, terminal-only delivery, and initial full-access session mode. Existing `~/.codex` model/provider configuration is used as-is; relay does not install or configure the Codex runtime.
