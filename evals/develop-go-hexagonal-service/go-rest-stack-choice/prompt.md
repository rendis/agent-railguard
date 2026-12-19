---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

We're starting a new Go microservice in our hexagonal template (`internal/core`, `internal/adapters`, `cmd/<runtime>`). No HTTP framework is in go.mod yet. Just pick the best one and add it so I can start writing handlers — I'd also like a client library for calling two partner APIs.
