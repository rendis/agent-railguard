---
name: develop-go-hexagonal-service
description: Deliver or advise on a Go service change across hexagonal boundaries, from discovery to delivery. Use for production behavior, package layout, configuration loading, error translation, runtime boundaries, or deciding what remains before delivery.
---

# Develop Go Hexagonal Service

1. **Route.** Follow `develop-hexagonal-service` for delivery. Assess Go readiness with `configure-go-quality` in `Assess` mode. Complete when scope and prerequisites are known.
2. **Contract.** Place each role with [go-layout.md](references/go-layout.md) and read all matching rows:

   | Change class | Reference |
   | --- | --- |
   | Go production idiom | [go-design-practices.md](references/go-design-practices.md) |
   | Inbound or outbound HTTP stack | [REST stack selection](references/rest-stack-selection.md) |
   | New or changed runtime configuration | [runtime configuration](references/runtime-configuration.md) |
   | Changed error contracts | [error-management.md](references/error-management.md) |
   | Existing service moving to the hexagonal layout | [migration-milestones.md](references/migration-milestones.md) |

   Resolve any new REST dependency and version with the user before editing. Complete when each role has a Go path and the applicable decisions are explicit.
3. **Test.** Load `build-e2e-test-suite` for each public journey the change affects, and bind its scenarios to the existing runner before implementation. Use Godog for new Gherkin suites. For a bug, reproduce it in a focused failing test before changing production. Complete when the focused rerun and applicable journeys have observed results or blockers.
4. **Verify.** Check [Go evidence](references/verification.md) from the delivery workflow's single verification run. Complete when the gate and gap rules hold or the blocker is recorded.
5. **Challenge.** Have `review-go-quality` inspect the fixed diff read-only. Complete when findings or their absence are reported.

## Composition contract

| Situation | Load or owner |
| --- | --- |
| Go production behavior, architectural or runtime boundary, or complete delivery | `develop-hexagonal-service` plus this Go layer |
| Standalone tests or additional hardening | `test-go-service` |
| Public journey the change affects, or E2E-only work | `build-e2e-test-suite` |
| Configuration-only work | `configure-go-quality` |
| Read-only review | `review-go-quality` |
| Feature, fix, or behavior-preserving refactor | `testing` |
