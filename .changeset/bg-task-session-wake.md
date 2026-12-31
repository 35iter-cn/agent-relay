---
"agent-relay": patch
---

Extend idle worker and pool reclamation to 24 hours so background tasks can run for their full deadline, and route settled auto-wake turns on loop rounds into the round's first message thread just like conversation auto-wakes.
