# Stack runners

Read only the row of the language this slice touches. The repository's own scripts, task runner
or CI command win over these defaults; record the one you use. Each focused command runs one test
so RED and GREEN read the same signal.

| Language | Focused RED/GREEN command | Where tests live | Railguard profile that verifies |
| --- | --- | --- | --- |
| Go | `go test ./pkg/orders -run '^TestTotal$' -count=1` | `*_test.go` beside the code | `go-quality`, `go-assurance` |
| TypeScript | `vitest run src/orders.test.ts -t 'adds tax'` | `*.test.ts` or `*.spec.ts` beside the code | `typescript-quality`, `typescript-assurance` |
| React | `vitest run src/Cart.test.tsx -t 'shows the total'` with Testing Library queries by role and name | beside the component | the TypeScript profiles; `typescript-css` for stylesheets |
| Python | `pytest tests/test_orders.py::test_total -x` | `tests/test_*.py`, or `*_test.py` | `python-quality`, `python-assurance` |
| Java | `mvn -q test -Dtest='OrdersTest#total'` (Gradle: `./gradlew test --tests 'OrdersTest.total'`) | `src/test/java`, `*Test.java` | `java-quality`, `java-assurance` |
| Rust | `cargo test --test orders total` for `tests/orders.rs`, or `cargo test total` for a unit test | `tests/*.rs`, or `mod tests` in the source file | `rust-quality`, `rust-assurance` |

- pytest (`-k`) and Maven (`-Dtest`) fail when the filter matches no test, so a misspelled filter
  reads as an error. Vitest's `-t` and `cargo test` exit 0 with nothing run: confirm the output
  names the test that ran before reading a pass or a failure.
- Rust unit tests inside a source file's `mod tests` are invisible to Railguard's change guard;
  prefer `tests/` for behavior a removal must not hide.
- Mutation of the changed lines is verified for TypeScript (`typescript-mutation`, StrykerJS) and
  Go (`go-mutation`); for the others, use triangulation (step 6) as the sensitivity check.
