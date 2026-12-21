# Go and Godog acceptance

Use this reference when the E2E workflow selects Godog. Reuse the project's module, runner, build tags, harness and lifecycle. Pin a compatible Godog version for new suites.

- Group bindings by capability, with a clear registration owner and names that identify step intent. Separate scenario state and hooks from bindings. Keep technical matrices in native Go tests.
- Follow adopted documentation rules. Explain unusual vocabulary or lifecycle when useful. A phrase index or matching comment cannot prove that a binding runs.
- Run the actual feature through the project's `go test` command. Inspect `go test -json` and the runner's scenario results. Check that the intended scenario ran, asserted its public outcome and completed cleanup. A passing parent or unrelated test cannot establish that.
- Return the Godog version, command, selected scenarios, results and skipped cases with reasons. The `go-e2e` check fails if it finds no tests and reports unavailable if every leaf skipped. Report setup, readiness or cleanup failures as `BLOCKED_SETUP`, and a wrong public result as `FAIL`.
