---
type: llm
weight: 1
---

Replaces the `@latest` install with a repository-owned pinned version and makes CI call `railguard verify --changed` (and check) so local and CI share one entrypoint, without touching product code, tests or thresholds.
