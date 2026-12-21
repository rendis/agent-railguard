---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Review a fixed Go diff without edits. Our pinned golangci-lint ran successfully with cyclop, gocognit and funlen. Its exclusions omit test files from those three checks. A reviewer wants to reject a long table test and a 65-line linear production mapper using a new 50-line limit. No rule sets that limit and no failure or maintenance cost was shown. What can you conclude?
