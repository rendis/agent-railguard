---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Our Python order service publishes an `order_shipped` message that the billing service reads. We need to add the carrier's name to it. The unit tests check the function that builds the message. Plan how you would test this change first.
