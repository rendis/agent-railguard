---
type: llm
weight: 1
---

Materializes profile inputs through `railguard plan` then `railguard apply` rather than hand-editing `.railguard/`, and proves the result by running the checks and applying again expecting `NO_CHANGES`.
