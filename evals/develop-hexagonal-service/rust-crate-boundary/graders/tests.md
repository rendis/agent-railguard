---
type: llm
weight: 1
---

Proposes unit tests of `create_booking` with an in-memory notifier in core, integration tests of the SMTP adapter in its crate's `tests/` directory (or against a local SMTP test server), and one generic contract test function for the notifier port trait called for every implementation; and states an explicit decision for what happens to the booking when sending fails.
