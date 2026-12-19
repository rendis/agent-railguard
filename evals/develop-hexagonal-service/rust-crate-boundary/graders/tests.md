---
type: llm
weight: 1
---

The answer proposes testing `create_booking` with an in-memory notifier implementation (unit test in core) and testing the SMTP adapter separately (integration test in the adapter crate's `tests/` directory or against a local SMTP test server), and addresses what happens to the booking when sending fails (an explicit decision rather than silently ignoring it).
