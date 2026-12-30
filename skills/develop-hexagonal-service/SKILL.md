---
name: develop-hexagonal-service
description: Deliver, review or advise on a change across hexagonal boundaries (core, ports, adapters, composition root) in any language. Use for production behavior, architecture, dependency placement, error translation or runtime boundaries in a ports-and-adapters service.
---

# Develop Hexagonal Service

## Deliver one slice at a time

1. **Route.** Follow the repository's declared architecture when it differs from this one. Find the current owner of the behavior, its consumers and its tests. Read the stack reference below, or load `develop-go-hexagonal-service` for Go when installed. Complete when the owner and the affected boundaries are named, or the request is already satisfied and you stop.
2. **Contract.** Number the acceptance criteria, with `define-acceptance-criteria` when installed. Write a public behavior first as an executable Gherkin `.feature` scenario with `build-e2e-test-suite`, unless the project uses another format. Ask the user before changing a public contract, persisted data, security or cost. Complete when every criterion has a planned proof.
3. **Develop.** Use `testing` for each slice, from the domain outwards. Run `railguard check` while working when configured. Replace obsolete internal paths in the same change, without aliases or fallbacks. Complete when the slice's tests went from FAIL to PASS, or stayed green through a refactor.
4. **Accept.** Run the public journeys the change affects, as `build-e2e-test-suite` defines them. A script that skips the public entry, or puts a fake where an official emulator exists, does not count. A setup or dependency failure is `BLOCKED_SETUP`, neither a pass nor a product failure. Complete when each journey has a result or none applies.
5. **Verify.** Run `railguard verify` once for the final candidate, or the project's own checks without Railguard. Confirm that the boundary check ran. Move a forbidden dependency instead of widening the rule. Complete when the checks pass or a blocker is recorded.
6. **Review.** Review the fixed diff read-only, with the stack's review skill when installed: correctness, simplicity, dependency direction, leaked provider types and test sensitivity. A fix needs new checks and a new review. Complete when no finding remains open.
7. **Deliver.** Reuse passing results only while the code, configuration and scope stay the same. Respect Git hooks. Complete when each criterion is reported with its proof or its blocker.

## The pattern

Dependencies point to the core. An import rule in the project's checks enforces it.

| Role | Owns | Never contains |
| --- | --- | --- |
| Domain | Invariants, policies, business errors | Frameworks, SDKs, protocol status, configuration |
| Application | Use cases, orchestration, output ports | Wiring, environment variables, concrete clients |
| Primary adapter | Decoding, mapping, invoking one use case | Business rules, direct persistence |
| Secondary adapter | One technology behind a port, its mapping and error translation | Business decisions |
| Composition root | Loading configuration, explicit wiring, start and drained shutdown | Application logic |

- **Ports** belong to the core, named by capability and never by technology. Create one only for a current external need. Swapping a technology touches its adapter and the composition root. If the port must change, it was leaking the old technology.
- **Contract tests.** Each port has one shared suite that every implementation runs, in-memory ones included. Adapters also run against the real dependency or its official emulator.
- **Models.** Keep a separate DTO when the boundary's fields or rules differ. Its mapper lives in the adapter.
- **Errors.** Each category lives beside the contract that returns it. Adapters translate provider errors, keep cancellation and deadlines recognizable, and never classify by message text. Expected business outcomes are results, not technical errors. Log once, where the final outcome is known.
- **Retries** have one owner and need a transient category, an idempotent operation, a deadline budget and backoff. Never retry every 5xx.
- **Configuration.** One infrastructure owner loads it once: process environment over a versioned file over typed defaults. Validate everything before building the graph and fail startup with one actionable message that shows no secret. Pass plain values to the core.

## References

| Situation | Reference |
| --- | --- |
| TypeScript / Node.js | [stacks/typescript.md](references/stacks/typescript.md) |
| Python | [stacks/python.md](references/stacks/python.md) |
| Java | [stacks/java.md](references/stacks/java.md) |
| Rust | [stacks/rust.md](references/stacks/rust.md) |
| Existing service moving to this layout | [migration-milestones.md](references/migration-milestones.md) |

For another stack, use its standard layout and an import-rule tool from its official documentation.

## Composition contract

| Situation | Load or owner |
| --- | --- |
| Production behavior, architectural or runtime boundary, or complete delivery | This workflow, plus `develop-go-hexagonal-service` for Go |
| Feature, fix, or behavior-preserving refactor | `testing` |
| Public journey the change affects, or E2E-only work | `build-e2e-test-suite` |
| Test-only, configuration-only or read-only review work | The stack's own skill, or `testing` for tests |
