---
type: llm
weight: 1
---

Proposes one shared contract suite: a function taking `*testing.T` and a factory that returns the `OrderRepository` interface with isolated state and cleanup, run against both the in-memory fake and the Postgres adapter, so the fake cannot drift from real behavior; names the defect class it catches (for example not-found or duplicate semantics differing between the two).
