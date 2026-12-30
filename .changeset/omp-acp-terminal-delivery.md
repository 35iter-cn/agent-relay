---
"agent-relay": minor
---

Pool `omp` over its ACP server (`omp --mode acp --auto-approve`) with shared multi-session processes, native steering, session close/load, and `PI_SESSION_ID`-based CLI identity resolution; all ACP pools now declare the same client capabilities with no terminal, filesystem, or elicitation/ask support, so agents use their own tools. Deliver each job turn once from its terminal answer: streamed deltas and pre-tool narration are activity only and no longer post as separate Slack messages, while steer, consecutive steer, settle-boundary resend, and loop quiet rules keep their behavior.
