---
name: define-acceptance-criteria
description: Use when a request's expected behavior is not yet written as testable criteria, before implementation. Turn a feature, bug, or change into numbered acceptance criteria with open questions, each traced to the test or manual check that will prove it.
---

# Define acceptance criteria

Write the result in the [format](references/format.md): criteria `AC-n`, questions `Q-n`, assumptions `A-n` and a proof row for each criterion.

1. **Source.** Read the request, the code and tests that own the behavior, and where the repository records criteria. Note limits the context already sets: latency budgets, data volume, roles, privacy, audit and compatibility. Complete when the actor, trigger and outcome are known or recorded as `Q-n`.
2. **Slice.** Keep one independently valuable outcome in scope. Complete when every other outcome is listed as out of scope.
3. **Draft.** Give each criterion one behavior with a trigger, an outcome visible from outside, and concrete values. Default to Given/When/Then, and use EARS (`When …, the <system> shall …`; errors as `If …, then …`) for constraints. Preserve the project's format. For a bug, state the defect as context, then the correct behavior and at least one criterion with `shall continue to` for what already works. Complete when the main flow is covered.
4. **Widen.** Consider limits, invalid input, dependency failure, permissions and leaked data, repeated or concurrent use, existing behavior and the constraints from step 1. A non-functional criterion needs a threshold and the condition it is measured under. Complete when each yields a criterion, a `Q-n` or a reason it does not apply.
5. **Unknowns.** Turn each open decision into a `Q-n` naming the criteria it blocks, or an `A-n` with the default and why. Ask before assuming anything that changes public behavior, stored data, security or cost. Complete when no criterion hides an invented decision.
6. **Trace.** Give each criterion the lowest level that observes it (`unit`, `integration`, `e2e`, or `manual` with steps and expected observation), its planned test and status `planned`. Unless the project has another format, an `e2e` row names the executable `.feature` file and the runner that will bind it. Complete when every criterion has a proof row and the open questions reached the user.

At delivery, update each row to `proved` with the test that passed or `blocked` with its cause. Claim acceptance only when every criterion in scope is `proved`.

## Composition contract

| Situation | Load or owner |
| --- | --- |
| Criteria already written and testable | Reuse them and add missing proof rows |
| Implementing the test behind a proof row | `testing` |
| An `e2e` proof row | `build-e2e-test-suite` |
| Open question blocks the slice | The user. Only the criteria it names wait |
