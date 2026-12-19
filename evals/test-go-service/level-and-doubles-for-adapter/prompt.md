---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

We wrote a Postgres implementation of `OrderRepository` (interface in the domain package). The only test so far uses a hand-written in-memory fake of the same interface. What tests do we still need, and where should fakes versus a real database be used?
