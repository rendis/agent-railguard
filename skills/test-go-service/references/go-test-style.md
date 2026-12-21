# Go test conventions

- Name `Test*`, `Fuzz*`, `Benchmark*` and `t.Run` cases by behavior and condition. Use tables for variations of the same rule. Let native structure show setup, action and assertions. Explain unusual invariants or budgets when needed.
- Keep seeds outside `f.Fuzz` and setup outside the benchmark loop. Mark failure-reporting helpers with `t.Helper()` and isolate resources with test-owned cleanup.
- Check stable errors with `errors.Is` or `errors.As`. Derive expected values independently of the code under test.
- Check the pinned `golangci-lint` configuration covers tests and inspect exclusions. Use enabled analyzers such as `thelper`, `usetesting` and `testifylint` without duplicating their runs. Only parallelize isolated tests. Report missing required analyzers separately.
- Keep lint results separate from evidence that the test detects the named defect.
