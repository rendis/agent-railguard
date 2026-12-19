# Go Verification

The generic Definition of Done still governs; this file names the Go gate, owners, and signals.

## The Go gate

`railguard verify --changed` runs gofmt, `go vet`, tests of changed packages, `golangci-lint` on new lines, `go-architecture` boundary checks, race tests, changed-line coverage (100% core, 80% elsewhere), mutation testing on changed lines, `govulncheck` when dependencies change, and E2E. `railguard check --changed` is the lighter subset the Stop hook and git hooks already run automatically. Once per module, `railguard verify` without `--changed` also checks the whole-module floor (100% core, 85% overall) and reports pre-existing debt outside the change. The exit code is the authority on these thresholds.

## Go owners

- test implementation, sensitivity, race, fuzz, mutation, or flakiness → `test-go-service`;
- pins, native configs, commands, CI, scopes, or ignore rules → `configure-go-quality`;
- read-only challenge of the fixed change → `review-go-quality`.

## Coverage gaps

The authorized changed or audited scope has zero unclassified gaps under `test-go-service`'s gap analysis, with no required item left `planned`, `blocked`, or `unavailable` unless the user accepts that named limitation; a block the change created or touched cannot be reclassified as `out_of_scope`, while visible pre-existing gaps stay reported without expanding edit scope.

## Go signals beyond the gate

Goroutines, channels, and shutdown need coordination tests beyond `-race`; parsers and decoders need native `go test -fuzz` with seeds; selected hardening (integration, contract, benchmark, flakiness) runs through `test-go-service`.
