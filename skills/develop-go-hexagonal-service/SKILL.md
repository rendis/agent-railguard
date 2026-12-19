---
name: develop-go-hexagonal-service
description: Deliver a Go change spanning hexagonal boundaries, from discovery through TDD, acceptance, verification, and review. Use for production behavior, architecture, or runtime-boundary changes needing coordinated implementation.
---

# Develop Go Hexagonal Service

This skill applies the generic hexagonal delivery workflow of the `develop-hexagonal-service` skill (Route, Discover, Contract, Develop, Accept, Verify, Challenge, Harden, Deliver) with Go specifics. Load that skill first and run its steps; each step below adds only what Go changes.

## Add the Go layer

1. **Route.** At the generic Route, load `develop-hexagonal-service` and check `configure-go-quality` readiness in `Assess` mode. Send test-only work to `test-go-service`, configuration-only work to `configure-go-quality`, and read-only review to `review-go-quality`. Complete when the generic routing and configuration readiness are both stated.
2. **Contract.** At the generic Contract, place each role with [go-layout.md](references/go-layout.md), then read all matching rows:

   | Change class | Reference |
   | --- | --- |
   | Go production idiom | [go-design-practices.md](references/go-design-practices.md) |
   | Inbound or outbound HTTP stack | [REST stack selection](references/rest-stack-selection.md) |
   | New or changed runtime configuration | [runtime configuration](references/runtime-configuration.md) |
   | Changed error contracts | [error-management.md](references/error-management.md) |
   | Existing service moving to the hexagonal layout | [migration-milestones.md](references/migration-milestones.md) |

   REST selection needs the user's decision through its two gates before any dependency changes. Complete when every role has its Go path and each matching reference's decisions are explicit.
3. **Test.** At Develop, `tdd` and `design-tests` stay the owners; at Accept, `build-e2e-test-suite` owns public journeys and `test-go-service` owns Go test-only work; at Harden, load `test-go-service` for signals beyond the gate (integration, contract, fuzz, benchmark, flakiness). Complete when each selected Go signal has a result or an honestly reported gap.
4. **Verify.** At Verify and Deliver, read [verification.md](references/verification.md) and run `railguard verify --changed` with exact pins and configs. Complete when the Go gate is green and its coverage-gap rule holds, or a blocked prerequisite is honestly recorded.
5. **Challenge.** Load `review-go-quality` read-only over the fixed change; a fix creates a new change and needs a new review. Complete when the review returns findings or states none exist.

## Composition contract

| Situation | Load or owner |
| --- | --- |
| Go production behavior, architectural or runtime boundary, or complete delivery | `develop-hexagonal-service` plus this Go layer |
| Standalone test-only work | `test-go-service` |
| E2E-only work | `build-e2e-test-suite` |
| Configuration-only work | `configure-go-quality` |
| Configuration readiness check during delivery | `configure-go-quality` in `Assess` mode |
| Read-only review | `review-go-quality` |
| Creating or redesigning a proof | `design-tests` once |
| Feature, fix, or behavior-preserving refactor | `tdd` |
