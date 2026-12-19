---
type: llm
weight: 1
---

Adds a criterion that addresses the silent loss itself: when a row cannot be imported, the user (or the sync job's report) observes which rows failed and why, instead of rows disappearing without an error; or raises this as an explicit open question rather than ignoring it.
