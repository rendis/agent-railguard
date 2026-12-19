---
type: llm
weight: 1
---

After GREEN, checks whether a hardcoded or partial implementation (for example only the 10% case, or the cap ignored) would still pass and adds a discriminating test for the cap and the expired code, or states why none is needed. Ends by running or naming `railguard verify --changed` and reports the seam, RED failure, GREEN rerun and verify outcome.
