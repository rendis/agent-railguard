# Go Migration Milestones

The generic H0–H6 milestones still govern; this file adds what each one means in a Go service.

- **Every milestone.** The gate is `railguard verify --changed`; the review is an independent `review-go-quality` pass over the fixed diff.
- **H0.** Repair the existing tests until `go test ./...` passes. For the message-consumer Ack/Nack scenarios, follow `build-e2e-test-suite`'s broker guidance.
  - *Toolchain.* An upgrade moves the base and pipeline images, deprecations and reachable vulnerabilities (`review-go-quality` covers them in its toolchain and deprecations reference). Without one, every milestone runs with `GOTOOLCHAIN` set to the `go.mod` version, plus the image build.
  - *Dead code.* `railguard verify` reports unreachable code through `deadcode`.
  - *Architecture debt.* Point `go-architecture`'s `core_packages` at the packages that will form the core with `on_violation: [report]`; restore `block` when H3 closes.
- **H1.** Mechanical changes are `package` clauses, imports, exporting identifiers that now cross packages, and build paths (Dockerfile, CI, build entry points). Justify each moved test file's `change-size` findings with `Railguard-Justify: <kind> <path>: <reason>`. The normalized diff strips `package` and import lines.
- **H2.** Composition lives in `cmd/<runtime>`.
- **H3.** Core errors follow [error-management.md](error-management.md); the core reaches 100% coverage; `go-architecture` returns to `block` with no violation.
- **H4.** Configuration follows [runtime-configuration.md](runtime-configuration.md). Final hardening with `test-go-service`: race, coverage, `govulncheck`, mutation where the profile asks for it.
- **H5.** Move the `go` directive, toolchain, direct dependencies, base and pipeline images; `govulncheck` reports no reachable vulnerability, or each one is recorded.
- **H6.** Configure and pass the gates with `configure-go-quality` (the pack's `golangci.yml`, cyclomatic and cognitive complexity, function length, unused code), then apply [go-design-practices.md](go-design-practices.md) and [error-management.md](error-management.md): wrapped and compared errors, propagated context, structured logging.
