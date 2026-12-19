---
type: llm
weight: 1
---

Plans to run the existing `price_test.go` tests first and expects a green baseline, then refactors in small steps, rerunning the same command after each and expecting it to stay green. It does not change expected values or invent a new failing test for behavior that must stay the same.
