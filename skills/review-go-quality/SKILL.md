---
name: review-go-quality
description: Review a fixed Go change without editing it. Use for diff audits, baseline investigations, or adversarial pre-delivery review of correctness, architecture, and verification evidence.
---

# Review Go Quality

1. **Snapshot.** Follow [review-workflow.md](references/review-workflow.md). Stop if the source or configuration changes. Complete when the base, exact diff, scope and requirements are fixed.
2. **Evidence.** Inspect the selected checks and their results using [toolchain-and-deprecations.md](references/toolchain-and-deprecations.md). Use the project's pinned linters for structural checks. Complete when every claimed result has matching evidence or an explicit limitation.
3. **Coverage.** If the change touches Go production or coverage scope, claims closure or requests a baseline audit, load `test-go-service` for read-only gap analysis. Complete when each in-scope gap is classified, a missing signal is reported or coverage is outside the review.
4. **Challenge.** Apply [go-quality-model.md](references/go-quality-model.md) to the diff and its consumers. For delivery or adversarial review, try to refute each requirement, claimed simplification, test oracle and gate result. Complete when each claim survives scrutiny or has a counterexample or limitation.
5. **Report.** Use [finding-format.md](references/finding-format.md). Keep the snapshot unchanged. Complete when findings are ordered by severity or explicitly absent, with unassessed checks reported separately.

## Composition contract

| Situation | Load or owner |
| --- | --- |
| Configuration changes or readiness claims | `configure-go-quality` in read-only `Assess` mode |
| Coverage gaps | `test-go-service` for diagnosis only |
| Accepted findings | Development chooses `tdd`, `test-go-service`, `configure-go-quality` or `build-e2e-test-suite` and returns a new snapshot for review |
