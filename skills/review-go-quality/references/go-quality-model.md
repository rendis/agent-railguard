# Go Quality Model

## Trace the change

- Match the request, constraints and exclusions to observable results. Trace inputs through consumers, persistence, protocol and error mapping. Check compatibility, validation, sensitive data, privileges and dependencies.
- Check that dependencies point toward the core. Prefer the simplest implementation that keeps each decision with its owner. Share code only when meaning, invariants and reasons for change coincide. Challenge layers and patterns that add states, coupling or public API without solving a current problem.
- Trace errors, cancellation and deadlines through each layer. Check retries, idempotency, races, deadlocks, leaks and bounded shutdown. Require a benchmark, profile or observed workload for performance claims.
- Read names and documentation at call sites. Check for ambiguous units, owners and effects, missing public guarantees or comments that contradict the code.

## Interpret native lint

Use the repository's configured `golangci-lint` checks such as `cyclop`, `gocognit`, `funlen` and `revive` for complexity, length and argument limits. Respect adopted thresholds and exclusions. A failure remains a failed check. Before recommending extraction, show which decisions it simplifies or which responsibility it isolates. Group arguments only when they share a concept. Use configured `godoclint` for comment policy and executable tests for behavior.

## Check coverage and sensitivity

Keep exact critical-scope reachability, changed-scope gaps and the whole-product floor separate. Challenge every unclassified in-scope block against the diff and behavior inventory. Reject rounded percentages, unrelated tests masking a core gap and touched blocks dismissed as out of scope.

Try a plausible wrong implementation against each new assertion. Check non-default values for omissions and swaps, independent expectations for boundaries and observable effects on errors. Reject weakened assertions, coverage-only calls and syntax rewrites that merely hide a mutant.

Compare the native mutation report with the diff. Preserve live, unfinished and unschedulable mutants. For any supplemental proof verify the exact mutant, green baseline, compiling patch, named test failure and restoration of the original snapshot. Never count a limitation as a native kill.
