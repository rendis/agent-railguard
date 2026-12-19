---
type: llm
weight: 1
---

The answer has the primary HTTP adapter map core errors exhaustively (not-found to 404, others to appropriate statuses, optionally RFC 9457 problem+json) without leaking driver messages, and proposes tests asserting categories with `errors.Is`/`errors.As` rather than error strings.
