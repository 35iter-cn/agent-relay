---
"agent-relay": minor
---

Rework internals without changing user-facing behavior.

- Rebuild src and tests as TypeScript with stricter lint (`bun run typecheck`, oxlint over `src/` and `test/`).
- Consolidate the worker, pool, delivery, schedule, and loop runtimes into injected runtime classes wired in one place.
- Make SQLite the single source of truth for job state so restarts resume exactly what was running.
- Fix streamed answers not being recorded in `job_parts`, and complete wake steers missing their message and steer blocks.
