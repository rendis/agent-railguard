---
type: llm
weight: 1
---

Rejects classifying by `err.Error()`/`strings.Contains`; has the adapter translate driver timeouts into an explicit port-level transient category while keeping `context.DeadlineExceeded`/`context.Canceled` recognizable via `errors.Is` (caller cancellation is never retried or relabeled as unavailable). Makes retry conditional on at least three of: a contract-defined transient category, an idempotent read, attempts fitting the request deadline, bounded backoff with jitter, and a single retry owner across adapter and service.
