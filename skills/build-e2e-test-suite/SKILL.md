---
name: build-e2e-test-suite
description: Build or repair executable end-to-end acceptance for public journeys. Use when a task needs proof across real system boundaries, including harness, readiness, cleanup, and FAIL/PASS/BLOCKED_SETUP classification.
---

# Build E2E Test Suite

1. **Discover.** Find the actor, the public entry and outcome, who produces the data the journey reads, who consumes its result, the dependencies, and the project's existing command and harness. Respect read-only scope. Complete when each is known.
2. **Design.** Reuse adequate scenarios and do not create scenarios for internal branches or unchanged refactors. Default to executable Gherkin `.feature` files bound to the project runner before implementation. Preserve an established format. Write one public behavior per scenario, without hosts, selectors or sleeps. Enter where the actor does, create the data the way its producer does, and read the outcome the way its consumer does. Keep technical matrices in native tests and use Playwright for frontend journeys. Complete when the scenario distinguishes success from failure and runs from the project command.
3. **Prepare.** Choose the environment with [environments.md](references/environments.md). For managed services read [cloud-emulators.md](references/cloud-emulators.md). For Ack or Nack outcomes read [broker-acknowledgement.md](references/broker-acknowledgement.md). Complete when each dependency has a mode and an owner for its lifecycle.
4. **Wire.** Keep the project's native command, package manager and lockfile, and use the runner's lifecycle APIs. Take setup steps from the official documentation of the pinned version. Add a command, alias or wrapper only for a consumer the current one cannot serve. Read [stack-runners.md](references/stack-runners.md) for the report each profile reads. The service suite runs with the same command locally and in CI. When the change alters what one service hands to another, also run the journey locally with the real neighbours, from their own checkouts and outside CI. Without such a change, that run is optional. When Railguard is configured and no selected profile runs the suite, propose the setting in [stack-runners.md](references/stack-runners.md#make-the-suite-count). Complete when the command, the verdict rule and what runs the suite on each push are explicit.
5. **Execute.** Use isolated data, readiness and cleanup with a deadline, and redacted diagnostics. Poll a public condition instead of sleeping. Complete when the verdict reflects the first causal failure or observed success.
6. **Return.** Report the command, versions, phase reached, evidence, cleanup, gaps and who acts next. Say which boundaries were real, emulated or simulated. Complete when the report and verdict agree with the evidence.

## Verdict

| Verdict | Structured status | When | Next |
| --- | --- | --- | --- |
| `PASS` | `completed` | Setup, action, public assertions and cleanup all succeeded | Deliver |
| `FAIL` | `failed` | The public action ran and its result was wrong | Reproduce it with a smaller test, fix it, rerun the journey |
| `BLOCKED_SETUP` | `blocked_setup` | A prerequisite, readiness, credential or cleanup problem | Send the cause to the harness owner. It is neither RED nor a pass |

A diagnostic retry never replaces the first failure.

## Composition contract

| Situation | Load or owner |
| --- | --- |
| Development workflow already active | That workflow remains the outer edit owner |
| Creating or changing a scenario | `testing` once |
| Go/Godog executable specification | `test-go-service` for runner evidence |
| Unit, integration, fuzz, contract or mutation | `testing`, plus the stack's testing skill |
