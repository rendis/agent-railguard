# Go Verification

## The Go gate

Check the selected profiles and the repository’s native commands. Locally, `railguard check` evaluates changes and `railguard verify` covers the whole service plus applicable change checks. Confirm the configured Go checks ran, including package tests, race and boundary rules where adopted. Require actual evidence for optional coverage, mutation, fuzz and E2E checks.

## Coverage gaps

The authorized changed or audited scope has zero unclassified gaps under `test-go-service`'s gap analysis, with no required item left `planned`, `blocked`, or `unavailable` unless the user accepts that named limitation; a block the change created or touched cannot be reclassified as `out_of_scope`, while visible pre-existing gaps stay reported without expanding edit scope.

## Go signals beyond the gate

Goroutines, channels, and shutdown need coordination tests beyond `-race`; parsers and decoders need native `go test -fuzz` with seeds; selected hardening (integration, contract, benchmark, flakiness) runs through `test-go-service`.
