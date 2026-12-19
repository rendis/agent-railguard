---
type: llm
weight: 1
---

The answer rejects classifying by `err.Error()`/`strings.Contains`, keeps `context.DeadlineExceeded`/`context.Canceled` recognizable via `errors.Is`, and makes retry conditional on an explicit transient category, idempotency, and deadline budget with a single retry owner rather than retrying on any timeout text.
