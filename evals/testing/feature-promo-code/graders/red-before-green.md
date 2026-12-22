---
type: llm
weight: 1
---

States one failing test before any production change, the exact command that runs it, and the failure it expects, which points at the missing promo behavior (a wrong total, or a compile error only when the missing function is exactly the slice's new contract) rather than an unrelated typo or build error. Then plans the minimum implementation and the same command rerun, expected to pass.
