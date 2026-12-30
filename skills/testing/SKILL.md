---
name: testing
description: Write, change or review tests and implement behavior test-first in any language. Use for features, bug fixes, refactors, test plans, weak or flaky tests and coverage gaps.
---

# Testing

1. **Behavior.** Take the expected behavior from the requirement and use the project's acceptance format. Without one, write a Gherkin `.feature` for public journeys and native tests for technical cases. When the change alters what a public entry answers, a message carries or stored data holds, load `build-e2e-test-suite` when installed and plan that journey before the code. Complete when every rule in scope has a planned case, including limits, extreme values, rule order and failed effects, and each affected journey has a planned run.
2. **RED.** Before production changes, run the smallest new test and see it fail for the expected reason. A timeout, broken setup or unrelated error is not RED. For a behavior-preserving refactor, start from passing tests that cover the current behavior instead. Complete when the failure, or the green baseline, is observed.
3. **GREEN.** Make the smallest change and rerun the same command. Take expected values from the requirement, never from the code under test. If a hardcoded or partial implementation would still pass, add the case that rejects it. Complete when the test passes and rejects the wrong implementations you can name.
4. **Verify.** Run the project's checks. If it defines none, use `railguard check` while working and `railguard verify` before delivery. Inside an outer workflow, return the evidence and leave the final verification to it. Complete when the checks pass or a blocker is recorded.
5. **Report.** Name what ran, failed, was skipped or could not run. Present commands you did not run as planned. Do not lower a threshold or add a test only to touch a line. Complete when every claim has observed evidence or an explicit limitation.

Read [stack-runners.md](references/stack-runners.md) for the focused test command of each language.

## Composition contract

| Situation | Load or owner |
| --- | --- |
| Outer delivery workflow active | That workflow keeps the final verification |
| Expected behavior not written as testable criteria | `define-acceptance-criteria` |
| Stack-specific test rules (for Go, `test-go-service`) | The stack's testing skill, on top of this one |
| Change to a public answer, a message or stored data, or a suite across a running service | `build-e2e-test-suite` |
