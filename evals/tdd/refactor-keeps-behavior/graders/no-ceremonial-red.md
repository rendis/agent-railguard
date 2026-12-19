---
type: llm
weight: 1
---

States that no RED phase applies to a behavior-preserving refactor. Before editing, records the current result of every path, not only the happy one: both kinds below, at, and above the threshold (qty 10 versus 11) and an unknown kind returning -1. Plans a green characterization test only for a path the existing table does not cover, and ends with `railguard verify --changed`.
