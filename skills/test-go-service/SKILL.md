---
name: test-go-service
description: Produce Go-specific test evidence. Use for standalone Go tests, coverage-gap analysis, or hardening such as fuzz, race, mutation, or flakiness.
---

# Test Go Service

1. **Scope.** Inspect the request, contracts, native commands and selected checks. For changes to existing behavior, establish a passing focused baseline before hardening. Read-only diagnosis can go directly to the relevant evidence. Complete when the risk, allowed edits and baseline are clear.
2. **Proof.** For new or redesigned tests, apply `design-tests` once. Choose the [lowest faithful level](references/go-test-levels.md) for each distinct risk. Complete when the command, observable result and defect it detects are explicit.
3. **Test.** Follow [Go test conventions](references/go-test-style.md) and use [doubles or contract suites](references/test-doubles-and-contracts.md) where needed. Run the focused test. Complete when the behavior and sensitivity are observed or the failure is recorded.
4. **Coverage.** For production changes, closure claims or audits, follow [coverage-gap-analysis.md](references/coverage-gap-analysis.md). For declared critical scope also apply [critical-code-assurance.md](references/critical-code-assurance.md). Complete when all applicable gaps are classified or limitations reported.
5. **Harden.** Use [advanced-testing.md](references/advanced-testing.md) for additional risk-specific probes beyond the gate. Prefer native reports and commands. Complete when each selected signal has a result or an explicit gap.
6. **Report.** Return commands, scope, results and unresolved risks. Keep production untouched on test-only work. Complete when each proof or limitation is linked to its behavior.

## Composition contract

| Situation | Load or owner |
| --- | --- |
| Active delivery | `develop-go-hexagonal-service` keeps edit authority |
| Feature or defect | `tdd` for test-first development and regression before repair |
| Missing pins, configs or commands | `configure-go-quality` |
| Public journeys | `build-e2e-test-suite` with isolated real dependencies, then official emulators, then explicitly configured contract-backed simulations |
| Go/Godog selected | [go-e2e-gherkin.md](references/go-e2e-gherkin.md) |
| Coverage review from `review-go-quality` | Read-only diagnosis and report, no hardening edits |
