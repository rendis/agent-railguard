---
name: build-e2e-test-suite
description: Build or repair executable end-to-end acceptance for public journeys. Use when a task needs proof across real system boundaries, including harness, readiness, cleanup, and FAIL/PASS/BLOCKED_SETUP classification.
---

# Build E2E Test Suite

## Prove one public journey

1. **Discover.** Read [discovery-and-routing.md](references/discovery-and-routing.md). Respect read-only scope. Complete when the actor, entry, public outcome, dependency boundaries, project command and harness are known.
2. **Design.** Reuse adequate scenarios and do not create scenarios for internal branches or unchanged refactors. For new or changed behavior, load `design-tests` once and follow [scenario-design.md](references/scenario-design.md) before implementation. Default to executable Gherkin `.feature` files bound to the project runner. Preserve established formats. Keep technical matrices in native tests and use Playwright for frontend journeys. Complete when the scenario distinguishes success from failure.
3. **Prepare.** Run the service suite locally and in CI. Keep cross-repository ecosystem runs optional and local. Prefer isolated real dependencies, then official emulators, then explicitly configured contract-backed simulations. For setup or diagnosis read [environment-strategies.md](references/environment-strategies.md). Consult [cloud-emulators.md](references/cloud-emulators.md) for managed services and [broker-acknowledgement.md](references/broker-acknowledgement.md) for Ack or Nack outcomes. Complete when each dependency has a selected mode and lifecycle owner.
4. **Wire.** Preserve each project’s native command. Prepare dependencies using version-matched official documentation and the project’s package manager and lockfile. Use native lifecycle APIs without a framework wrapper. Read [execution-contract.md](references/execution-contract.md) when changing the command and [stack-runners.md](references/stack-runners.md) for report formats. Complete when the command and verdict rule are explicit.
5. **Execute.** Follow [evidence-and-flakiness.md](references/evidence-and-flakiness.md). Use isolated data, bounded readiness and cleanup, and redacted diagnostics. An incorrect public result is `FAIL`. A prerequisite, readiness or cleanup problem is `BLOCKED_SETUP`. Require successful setup, action, public assertions and cleanup for `PASS`. Complete when the verdict reflects the first causal failure or observed success.
6. **Return.** Report the command, versions, seed, phase, evidence, cleanup and gaps. Route a functional failure to focused TDD and rerun. Report a setup blocker to its owner and never use it as RED. Map structured status as `PASS` → `completed`, `FAIL` → `failed`, `BLOCKED_SETUP` → `blocked_setup`. Complete when the report and status agree with the evidence.

## Composition contract

| Situation | Load or owner |
| --- | --- |
| Development workflow already active | That workflow remains the outer edit owner |
| Creating or changing a scenario | `design-tests` once |
| Go/Godog executable specification | `test-go-service` for runner layout |
| Unit, component, integration, fuzz, race, contract, or mutation | Stack testing skill such as `test-go-service` |
| Functional `FAIL` | Smallest behavioral owner, then rerun the journey |
| `BLOCKED_SETUP` | Harness or configuration owner |
