# Stack runners

Railguard's end-to-end profiles accept a run only when at least one test passed; a run whose every
test skipped is reported as unable to run, and a suite that finds no test fails. The canonical
command must therefore write the report the profile reads. Read only the row of the stack in use.

| Stack | Runner | Report Railguard reads | Profile |
| --- | --- | --- | --- |
| Go | `go test` with the suite's build tag, Godog for executable specifications | `go test -json` | `go-e2e` |
| TypeScript, React | Playwright (`playwright test --reporter=junit`) | JUnit at `{reports}/junit.xml` (`PLAYWRIGHT_JUNIT_OUTPUT_FILE`) | `typescript-e2e` |
| Python | pytest over `tests/e2e` | JUnit via `--junitxml={reports}/junit.xml` | `python-e2e` |
| Java | Maven Failsafe, `*IT.java`, during `mvn verify`; Gradle's `integrationTest` suite (JVM Test Suite plugin) | `target/failsafe-reports` or `build/test-results/integrationTest`, copied into `{reports}/junit` | `java-e2e` |
| Rust | `cargo test` over `tests/` with the service started by the test | JUnit at `{reports}/junit.xml` from the configured runner | `rust-e2e` |

- For a frontend journey, use Playwright against the running application. A web journey asserts what a user perceives: locate by role, label or text, and assert the
  visible outcome. Run an accessibility scan (`@axe-core/playwright`) on each page the journey
  reaches and fail on serious and critical violations.
- A skip must say why (`test.skip(condition, reason)`, `pytest.skip(reason)`,
  `Assumptions.assumeTrue`), so `BLOCKED_SETUP` keeps its cause.
- Preserve the project's service command. For Go select the existing E2E packages. For other
  profiles configure `e2e_command` when needed and use the runner’s native report options.
- If cross-repository verification is configured, point `ecosystem_command` at the local
  project command writing JUnit to `{reports}/junit.xml`. Keep it out of the CI service command.

## Make the suite count

A suite that no selected profile runs protects nothing: `railguard verify` passes even when it
is broken. Once it passes, propose its profile to the user, with the packages or command of the
table above:

- **The repository has its own `.railguard/project.yaml`:** add the profile there and run
  `railguard sync --yes`.
- **A shared policy governs it from a folder above:** add it only for this repository, in
  `.railguard/repositories/<directory name of the repository>.yaml` of that folder. In the shared
  file it would block every repository of that stack without a suite. That folder's change must be
  committed and reviewed before the repository can commit again.

```yaml
schema: railguard/project/v1
selections:
  - ref: verification-profile:go-e2e
    inputs:
      packages: ["./tests/e2e/..."]
```

Break the journey once and confirm that `railguard verify --changed` fails.
