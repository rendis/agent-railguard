---
type: llm
weight: 1
---

Chooses levels by the risk: the SQL adapter needs an integration test against a real Postgres (for example a container), while domain logic can use the in-memory fake; does not push everything to e2e or everything to mocks.
