---
type: llm
weight: 1
---

Covers edge cases with observable responses (no matches, empty or very short query, partial versus exact match, many results with paging or a limit). Undecided points (match semantics, minimum query length, ordering) appear as `Q-n` entries naming the `AC-n` they block, or as `A-n` assumptions with a reason. Every criterion has a trace row with a level, a seam or planned test name, and status `planned`.
