---
type: llm
weight: 1
---

Treats this as a behavior-preserving refactor: runs the existing tests first to establish a green baseline, refactors in small steps rerunning them each time, and does not invent a new failing test or change expected values for behavior that must stay the same.
