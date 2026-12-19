---
type: llm
weight: 1
---

Declares `Repair` mode and routes any `.railguard/` change through `railguard plan` then `railguard apply` rather than hand-editing. Its proof plan, in order: run `railguard check --changed` and `railguard verify --changed`, confirm CI calls the same entrypoint, apply the same desired state again expecting `NO_CHANGES`, and take the final state from `node scripts/classify-readiness.mjs`. These are stated as planned steps with expected observations, not as results already seen.
