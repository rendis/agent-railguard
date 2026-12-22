# Go Migration Milestones

The H0–H6 milestones of `develop-hexagonal-service` still apply; this file adds what each one means in a Go service.

- **Every milestone.** The gate is `railguard verify`; the review is an independent `review-go-quality` pass over the fixed diff.
- **H0.** Repair the existing tests until `go test ./...` passes. For the message-consumer Ack/Nack scenarios, follow `build-e2e-test-suite`'s broker guidance.
  - *Toolchain.* An upgrade moves the base and pipeline images, deprecations and reachable vulnerabilities (`review-go-quality` covers them in its toolchain and deprecations reference). Without one, every milestone runs with `GOTOOLCHAIN` set to the `go.mod` version, plus the image build.
  - *Dead code.* `railguard verify` reports unreachable code through `deadcode`.
  - *Architecture debt.* Identify existing boundary violations and plan their removal without weakening enforcement.
- **H1.** Check package clauses, imports, identifiers exported across packages and build paths (Dockerfile, CI and build entry points). Verify that moved tests still run.
- **H2.** Composition lives in `cmd/<runtime>`.
- **H3.** Core errors follow [error-management.md](error-management.md); the core reaches 100% coverage; `go-architecture` returns to `block` with no violation.
- **H4.** Configuration follows [runtime-configuration.md](runtime-configuration.md). Final hardening with `test-go-service`: race, coverage, `govulncheck`, mutation where the profile asks for it.
- **H5.** Move the `go` directive, toolchain, direct dependencies, base and pipeline images; `govulncheck` reports no reachable vulnerability, or each one is recorded.
- **H6.** Configure and pass the gates with `configure-go-quality` (the pack's `golangci.yml`, cyclomatic and cognitive complexity, function length, unused code), then apply [go-design-practices.md](go-design-practices.md) and [error-management.md](error-management.md): wrapped and compared errors, propagated context, structured logging.
