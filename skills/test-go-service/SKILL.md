---
name: test-go-service
description: Go-specific test rules for tagged E2E suites, coverage gaps and thresholds, Gremlins mutation results and Godog. Use when writing, checking or diagnosing tests in a Go module.
---

# Test a Go service

Follow `testing` for the workflow. This skill adds only what is specific to Go.

1. **Run.** Start each E2E file with `//go:build e2e` and give its tests names that ordinary tests do not use. Pin Godog in new suites and confirm in `go test -json` that the intended scenario ran: a passing parent test is not enough. A run where every test skipped proves nothing; report missing setup as `BLOCKED_SETUP`. Complete when the intended tests ran or the blocker is recorded.
2. **Measure.** Use the project's thresholds. `go-assurance` defaults to 100% in core and 80% elsewhere; `--changed` measures only changed lines, so it says nothing about the rest of the package. In Gremlins only `KILLED` passes. Explain any other result, and never rewrite clear code to make a mutant disappear. Complete when each selected signal has a fresh result for its scope.
3. **Classify gaps.** A passing percentage is only a floor. For each uncovered block in the changed or audited scope, name the defect it could hide and add a test, remove dead code or record why it stays open. A block the change touched is always in scope. Use the project's own report, without adding a parser. Complete when the scope has zero unclassified gaps.

## Composition contract

| Situation | Load or owner |
| --- | --- |
| Test design and the test-first cycle | `testing` |
| Missing tools, pins, tags or configuration | `configure-go-quality` |
| Public journey the change affects, or any E2E suite | `build-e2e-test-suite` |
| Called by `review-go-quality` | Diagnose gaps without editing |
