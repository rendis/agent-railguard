---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

We're adding a password rule to signup: at least 12 characters, must not contain the user's email local part, must not be in the top-1000 breached list, and after 5 failed attempts the account locks for 15 minutes. Before I start writing tests, what should the test plan look like?
