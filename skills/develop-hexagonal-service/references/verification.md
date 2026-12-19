# Verification and Definition of Done

## The gate

A change is done when the repository's gate passes on it: `railguard verify --changed` when Railguard is installed, otherwise the native command CI runs. The gate includes the stack's boundary check (see the stack reference); a gate that cannot detect a core importing an adapter does not verify this architecture, so report that gap. Treat the exit code as the authority on thresholds; do not re-derive or restate them by hand.

## Route every failure to its owner

- behavior or functional E2E assertion → `tdd` through development;
- test implementation, sensitivity, race, fuzz, mutation, or flakiness → the stack's testing skill, else `design-tests` for the proof;
- pins, native configs, commands, CI, scopes, or ignore rules → the stack's configuration skill, else the repository's configuration owner;
- boundary-rule violation → development: move the dependency, never widen the rule;
- E2E setup, readiness, journey, or cleanup → `build-e2e-test-suite`;
- contextual design or semantic finding → development, after read-only review.

Never silence an analyzer, lower a threshold, expand an exclusion, weaken an assertion, add a coverage-only call, or rewrite equivalent syntax just to stop a tool reporting. Prove a false positive, or fix the behavior or design behind it.

## Choose signal the gate cannot give you

The gate proves what it measures; a risk beyond that still needs a deliberately chosen signal that detects a distinct defect class:

| Observed change or risk | Additional signal |
|---|---|
| Critical invariant, branch, classification, mapper | Semantic oracle review beyond any mutation score |
| Parser, decoder, untrusted input | Bounded fuzz or property test with seeds and invariants |
| Concurrency, lifecycle, shared state | Coordination and shutdown tests |
| Driver, query, broker, serialization, real protocol | Integration or contract suite against the real dependency |
| Substitutable implementations of one port | Shared port contract suite plus technology-specific tests |
| Performance requirement | Benchmark or profile against a declared budget |
| Inter-service contract, persistence, real topology | Full-stack or faithful environment when isolated E2E cannot prove it |

## Fix the reviewed snapshot

Fix the change under review to a Git identity plus the exact worktree diff when dirty; review stops if source or configuration changes underneath it. A crash, timeout, broken setup, missing tool, skipped stage, or partial artifact is not a pass and not behavioral RED.

## Resolve project commands

When a repository lacks `railguard` or layers native gates on top of it, inspect instructions, the native task surface, configs, and CI to find the standard gate, hardening command, E2E profiles, and non-executable exceptions. Prefer direct pinned tools and native task dependencies over a custom runner or a proprietary aggregate report.

## Report honestly

Delivery closes when: discovery states what existed and why the change verifies, extends, reuses, extracts, replaces, or creates; the design-lens answers are recorded; the gate passes; adversarial review has no unresolved finding; every selected hardening signal has a result; every in-scope behavior row is classified, with nothing this change touched left `planned` or moved to `out_of_scope`; the diff carries no accidental edits, metric gaming, unused abstractions, compatibility debris, or unrelated cleanup; and commands, results, blockers, and unobserved dimensions are reported plainly. A required signal that stays unavailable or blocked keeps delivery partial unless the user explicitly accepts that limit. Passing these gates is not deployment or operational approval.

## A finding a person must accept

Fix a `change-integrity`, `change-size` or `secret-exposure` finding at its cause. When an intended change still trips one (tests deleted because another suite now covers them, a reviewed large diff), ask a person to accept it: make an empty commit before the change whose message ends with `Railguard-Request: <check-kind>: <reason>`, commit the change, and open a pull request. The check then reports `pending`, which is not a failure locally and not an acceptance: CI passes it only when a configured approver approves the pull request's head commit. Report every pending finding to the user as waiting for their approval. Never write the trailer that accepts a finding yourself; that is a person's decision.
