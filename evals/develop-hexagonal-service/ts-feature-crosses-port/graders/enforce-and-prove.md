---
type: llm
weight: 1
---

The answer proposes extending the dependency-cruiser rules (or an equivalent boundary check) so `src/application` cannot import adapters, and a test-first plan: a failing test of `PlaceOrder` with an in-memory port implementation first, plus an adapter-level test against a stubbed or real warehouse covering 201, 409 and 5xx mappings.
