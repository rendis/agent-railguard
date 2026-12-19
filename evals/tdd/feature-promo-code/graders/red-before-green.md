---
type: llm
weight: 1
---

Writes a failing test before any production change and states the exact command and the observed failure, which points at the missing promo behavior rather than at a typo or build error unrelated to the slice. Only then implements the minimum and reruns the same command to show it passing.
