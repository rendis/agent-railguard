# Toolchain and Deprecations

## Evidence states

| State | Meaning |
|---|---|
| pass | The command ran over the declared snapshot and scope and completed successfully |
| fail | The command ran and reported defects or an execution/configuration error |
| not evaluated | The dimension was not run or does not apply |
| unavailable | An applicable tool or prerequisite is not reproducibly accessible |

Keep `unavailable` and `not evaluated` distinct from `pass`.

## Consume reproducible gates

- Check the commands, pins, profiles and scopes actually exercised. A successful baseline does not prove optional mutation, coverage, fuzz or E2E checks ran.
- Run any additional tool only against the fixed snapshot, without mutating the module, task surface, configuration, or dependency graph, and record its version, effective configuration, packages, flags, exit code, and relevant environmental constraints.
- An unpinned global binary may provide local diagnosis, but it cannot prove a reproducible gate.
- When configuration state is unclear enough to affect a claim, consume `configure-go-quality` in `Assess` mode — it owns adoption, pins, profiles, migration, and analyzer de-duplication; review owns interpretation.

## Interpret signals beyond the harness

- `go test` proves behavior only for executed paths and assertions; `go vet` supplies heuristic diagnostics, not a correctness proof; `go test -race` detects races only in concurrency paths the run executes.
- Inspect `golangci-lint`'s effective linters, exclusions, tests setting, version, and scope before attributing a result to it, and consolidate overlapping diagnostics under one cause — do not report the same Staticcheck, `gosec`, or `gocritic` result twice.
- `govulncheck` reports vulnerability reachability from module and package graphs; keep its evidence distinct from lint.

## Review deprecations

Use Staticcheck SA1019 or an existing configured equivalent. Confirm the symbol is reached in the reviewed scope, inspect the authoritative replacement documentation for the effective dependency version, and evaluate compatibility and migration impact. When no reproducible analyzer is available, inspect `Deprecated` comments in touched APIs as partial evidence, mark automated coverage unavailable, and do not claim a clean pass.

## Review vulnerabilities and failures

Distinguish a reachable vulnerability, a vulnerable but unexercised dependency, an outdated version, and unavailable advisory evidence. Record whether test binaries were included, and respect network, cache, privacy, and source constraints.

A crash, timeout, invalid configuration, non-compiling package, or unavailable advisory source is not a clean result. Classify it from the cause, preserve the first useful diagnosis, and repeat only after the snapshot or cause changes.
