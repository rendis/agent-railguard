---
name: develop-hexagonal-service
description: Deliver a change across hexagonal boundaries (core, ports, adapters, composition root) in any language, from discovery through TDD, acceptance, verification, and review. Use for production behavior, architecture, or runtime-boundary changes in a ports-and-adapters service.
---

# Develop Hexagonal Service

## Close one verified delivery

1. **Route.** Read governing instructions and any active spec, then [change-routing.md](references/change-routing.md). Use this workflow for production behavior, an architecture or runtime boundary, or a full delivery; leave standalone test, E2E, configuration, or read-only review work to its own skill, and skip entirely for documentation- or explanation-only requests. Identify the stack and read its row of *Stack references*; when a stack-specific delivery skill is installed (for Go, `develop-go-hexagonal-service`), load it now: it adds its layer to every step below. Complete when the boundary, the stack reference, and the applicable focused skills are stated.
2. **Discover.** Read [implementation-analysis.md](references/implementation-analysis.md) and the [design lens](references/design-lens.md). Search behavior (not just names): tests, consumers, dependencies, configured capabilities, library types, public contracts, persistence, and baseline failures. When the expected behavior is not yet written as testable acceptance criteria, load `define-acceptance-criteria` when installed, or write numbered criteria with their proofs here. Classify the request as verify, extend, reuse, extract, replace, or create, and record capability, ownership, deterministic-transformation/effect split, simplest end-to-end slice, compatibility evidence, debt class, and a falsifiable test strategy. Complete when these are recorded, and stop without editing if the request is already satisfied.
3. **Contract.** Before coding a public behavior, define or update its executable Gherkin `.feature` scenario with `build-e2e-test-suite`, respecting an existing project format. Trace actor → entry → application → external capability → composition. Read all matching rows:

   | Change class | Reference |
   | --- | --- |
   | Crossed hexagonal boundaries | [architecture-contract.md](references/architecture-contract.md) and the stack reference |
   | New or changed runtime configuration | [runtime-configuration.md](references/runtime-configuration.md) |
   | Changed error contracts | [error-management.md](references/error-management.md) |
   | Existing service moving to the hexagonal layout | [migration-milestones.md](references/migration-milestones.md) |

   Present options when compatibility, data, architecture, migration, external consumers, or cost needs a user decision; otherwise pick the simplest durable solution, replace obsolete internal paths atomically, and add no fallback, alias, or speculative abstraction. Complete when the selected contracts are explicit and any obsolete-path replacement is decided.
4. **Develop.** Load `tdd` for a feature, fix, or behavior-preserving refactor; load `design-tests` once only when a proof is created or materially redesigned. Start with a failing case for a feature or a focused regression reproducing the bug before its fix. Implement the smallest working slice. Use `railguard check` while iterating when configured. Refactors need a green safety net and must not manufacture RED. Complete when the slice's behavior contract closes through observed FAIL→PASS or an explicit green safety net.
5. **Accept.** Load `build-e2e-test-suite` when a public journey or runtime boundary applies. Route a functional failure to its smallest behavioral owner and rerun the journey. Setup, dependency, readiness, or cleanup failure is `BLOCKED_SETUP` — preserve diagnostics; it is neither pass nor product failure. Complete when applicable journeys show `PASS`, `FAIL`, or `BLOCKED_SETUP`, or none applies.
6. **Verify.** Read [verification.md](references/verification.md). Run `railguard verify` once for the final candidate, or the native gate without Railguard. Confirm the stack’s boundary check ran. Route failures to their owner, fix the cause and retest. Complete when the gate is green or a blocked prerequisite is recorded.
7. **Challenge.** Review the fixed change read-only — with the stack's review skill when installed, otherwise against [verification.md](references/verification.md) and the design lens: alignment, correctness, simplicity, reuse, effect isolation, dependency direction, pattern need, compatibility, debt, naming, documentation, and test sensitivity. A fix creates a new change and needs a new review. Complete when the review returns findings or states none exist.
8. **Harden.** Select signals beyond the gate from the risk table in [verification.md](references/verification.md) — integration, contract, fuzz, benchmark, flakiness — using the stack's testing skill when installed. A hardening edit starts a new verify-and-review cycle. Complete when every selected signal has a result or an honestly reported gap.
9. **Deliver.** Inspect the diff and reuse passing results only for the same candidate, configuration, command and scope. Repeat verification and review after changes. Respect Git hooks and CI independently. Report each criterion’s proof or blocker, the commands and any unobserved risks. Complete when [verification.md](references/verification.md) is satisfied.

## Stack references

Read the one row matching the service's language for its layout, boundary enforcement, test layers, and config and error idioms.

| Stack | Reference |
| --- | --- |
| TypeScript / Node.js | [stacks/typescript.md](references/stacks/typescript.md) |
| Python | [stacks/python.md](references/stacks/python.md) |
| Java | [stacks/java.md](references/stacks/java.md) |
| Rust | [stacks/rust.md](references/stacks/rust.md) |
| Go | [stacks/go.md](references/stacks/go.md) |

Another stack applies the same roles: find its standard layout and an import-rule tool from official documentation, and record the choice.

## Composition contract

| Situation | Load or owner |
| --- | --- |
| Production behavior, architectural or runtime boundary, or complete delivery | This workflow |
| Stack-specific delivery layer installed (for Go, `develop-go-hexagonal-service`) | That skill, on top of this workflow |
| Standalone test-only work | The stack's testing skill, or `tdd` |
| E2E-only work | `build-e2e-test-suite` |
| Configuration-only or read-only review work | The stack's configuration or review skill |
| Creating or redesigning a proof | `design-tests` once |
| Feature, fix, or behavior-preserving refactor | `tdd` |
