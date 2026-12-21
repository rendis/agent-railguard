---
name: define-acceptance-criteria
description: Use when a request's expected behavior is not yet written as testable criteria, before implementation. Turn a feature, bug, or change into numbered acceptance criteria with open questions, each traced to the test or manual check that will prove it.
---

# Define acceptance criteria

The output is a criteria set: numbered criteria `AC-1`, `AC-2`, … each stating one observable behavior; open questions `Q-n` and assumptions `A-n`; and a trace from every criterion to its proof. Done when every criterion is numbered, testable, and traced to a proof, and every unknown is a listed question or a stated assumption.

## Write one criteria set

1. **Source.** Read the request, its linked issue or spec, the code and tests that own the behavior today, and any repository convention for where criteria live. Record facts the context already fixes (limits, budgets, roles, data volume, compatibility promises) so the criteria inherit them. Complete when the actor, the trigger, and the intended outcome are each stated in one sentence, or recorded as `Q-n`.
2. **Slice.** Check the request against INVEST in [criteria-checklist.md](references/criteria-checklist.md). A request holding several independently valuable outcomes gets split; write criteria for the slice in scope and name the rest. Complete when one slice is in scope and every other outcome is listed as out of scope.
3. **Draft.** Read [notation.md](references/notation.md) and write the main flow, one behavior per criterion. For new or changed public behavior, default to Gherkin Given/When/Then before implementation. Reuse the project’s acceptance format where established. A bug gets the defect triad: the correct behavior plus at least one unchanged-behavior criterion guarding what already works. Complete when the main flow is covered and every criterion names its trigger or state and an observable response.
4. **Widen.** Walk every coverage prompt in [criteria-checklist.md](references/criteria-checklist.md): boundaries, invalid input, dependency failure, permissions, state and concurrency, and the non-functional constraints that matter here. A non-functional criterion carries a threshold and the condition it is measured under. Complete when each prompt yields a criterion, a `Q-n`, or a one-line reason it does not apply.
5. **Unknowns.** Every decision the request leaves open becomes a `Q-n` naming the criteria it blocks, or an `A-n` stating the default chosen and why. Ask the user before assuming anything that changes public behavior, persisted data, security, or cost. Run the testability checks in [criteria-checklist.md](references/criteria-checklist.md) on every criterion. Complete when every criterion passes those checks and no gap is filled by unstated invention.
6. **Trace.** Give each criterion its proof: level (`unit`, `integration`, `e2e`, or `manual`), the seam or planned test name, and status `planned`. Pick the lowest level that observes the behavior through a public seam; `e2e` for journeys across real boundaries; `manual` only when automation cannot observe the outcome, with exact steps and the expected observation. Complete when every criterion has at least one proof row and every proof row points to a criterion.
7. **Record.** Follow the repository's convention for where criteria live. Trace scenarios to executable .feature files and their native bindings. In planning or read-only work, return the proposed scenarios inline and mark them planned. Use the layout in [worked-example.md](references/worked-example.md). Complete when criteria, questions, assumptions, and trace sit in one place and the open questions are surfaced to the user.

## At delivery

Update each trace row to `proved` with the test or check that passed, or to `blocked` with its cause. A criterion changed during implementation is edited in place and its proof rechecked; a dropped criterion stays listed as `removed` with the reason. Delivery claims acceptance only when every in-scope criterion is `proved`.

## Composition contract

| Situation | Load or owner |
| --- | --- |
| Criteria already written and testable | Reuse them; only add missing trace rows |
| Designing the test behind a trace row | `design-tests` |
| Implementing a criterion test-first | `tdd` |
| An `e2e` trace row | `build-e2e-test-suite` |
| Open question blocks the slice | The user; implementation waits on blocking `Q-n` only |
