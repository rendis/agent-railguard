---
name: review-go-quality
description: Review a fixed Go change without editing it. Use for diff audits, baseline investigations, or adversarial pre-delivery review of correctness, architecture, and verification evidence.
---

# Review Go Quality

1. **Snapshot.** Fix the base, the exact diff, the scope and the requirements. Stop if the source or configuration changes. Complete when all four are recorded.
2. **Version.** Judge the code against the Go version in `go.mod` and the pinned dependencies, not against memory. Follow [versions.md](references/versions.md). Complete when outdated or deprecated use in the diff is reported or the check is recorded as unavailable.
3. **Evidence.** Reuse a result only for the same snapshot, configuration, command and scope. Otherwise run the project's command, `railguard check` for changes or `railguard verify` for the full gate. Keep `pass`, `fail`, `unavailable` and `not evaluated` apart: a ready setup is not a passing check, and a passing profile says nothing about checks it does not include. Complete when every claimed result has matching evidence or a stated limitation.
4. **Coverage.** If the change touches Go production or coverage scope, load `test-go-service` for read-only gap analysis. A passing percentage cannot close a gap. Complete when no unclassified in-scope block remains or the missing signal is reported.
5. **Challenge.** Check that dependencies point toward the core. Try to refute each requirement, claimed simplification and gate result. For each new assertion, look for a plausible wrong implementation it would accept. Apply the project's adopted limits, without inventing new ones. Complete when each claim survives or has a counterexample.
6. **Report.** Order findings by severity in the format below. Complete when findings are listed or explicitly absent, the checks not assessed and the author's unproven claims (such as "tests to follow") are listed as unverified, and each accepted finding names the skill that would fix it.

## Finding

```text
[High] Preserve caller cancellation
Location: internal/adapters/secondary/api/client.go:74
Evidence: the branch converts context.Canceled into ErrUnavailable.
Impact: the consumer retries canceled work during shutdown.
Recommendation: return context.Canceled without translating it.
Verification: canceled-context test plus the package's tests.
```

Use `Critical`, `High`, `Medium` or `Low` by impact and likelihood. Report one cause per finding with executable or contractual evidence. Leave out preferences, and existing debt the change does not touch. With none, say "No actionable findings were found".

## Composition contract

| Situation | Load or owner |
| --- | --- |
| Configuration changes or readiness claims | `configure-go-quality` in read-only `Assess` mode |
| Coverage gaps | `test-go-service` for diagnosis only |
| Accepted findings | Development chooses `testing`, `test-go-service`, `configure-go-quality` or `build-e2e-test-suite` and returns a new snapshot for review |
