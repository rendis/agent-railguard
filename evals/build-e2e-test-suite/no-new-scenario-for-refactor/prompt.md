---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

We're refactoring the internals of the invoicing module (splitting one big function into three). The behavior is meant to stay identical. We already have an e2e scenario 'customer receives an invoice after checkout' that runs with `make e2e`. Should I add e2e scenarios for each of the three new functions?
