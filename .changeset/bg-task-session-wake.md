---
"agent-relay": patch
---

Extend idle worker and ACP pool/OpenCode server reclamation to 24 hours so background tasks can run for their full deadline, and route settled auto-wake turns on loop rounds into the round's first message thread just like conversation auto-wakes. Auto-wake/synthetic turns now open a synthetic turn on `turn_start` that reports Slack Agent Sessions `processing` status while running and clears it on every settle path; empty auto-wake turns stay quiet.
