# Native Deterministic Go Gates

## Encode only decidable policy

Classify every adopted requirement:

- **Mechanical:** a stable command over an explicit scope that fails non-zero with a useful diagnostic.
- **Contextual:** evidence and a decision question for a reviewer — never a numeric proxy standing in for judgment.
- **Exploratory:** a probe (fuzzing, mutation-sensitivity) whose useful failures get promoted into a deterministic regression.

Keep CI runnable from a clean clone using only repository pins, configs and native commands. Set scope in the selected profile inputs. Never depend on installed skills, developer paths or agent-only helpers.

## Coverage and mutation

Use the native verdict and exact counts. Verify core and changed scope separately. The whole-product percentage is a mechanical regression floor. It does not classify uncovered behavior or prove that assertions are independent.

Keep the mutation engine's report and exit code intact. For an exact mutant the engine cannot schedule, `test-go-service` may supply optional sensitivity evidence in a disposable checkout. Report `SATISFIED_WITH_PROVED_TOOL_LIMITATION` separately only if every unresolved native mutant has a successful proof and no other failure exists. Otherwise report `FAILED` or `BLOCKED_SETUP`. Never count a supplemental proof as a native kill, waive a failed gate or rewrite source merely to hide a mutant.

## Preserve replicability, not byte identity

Formatting, module verification, static analysis, exact coverage counts, and fixed regression suites give a pure verdict for the same snapshot. Race, bounded fuzz, mutation ordering, timings, and E2E traces may vary in noisy bytes — require the same verdict class, scope, seed/budget, and invariants, not identical output. Version only what reproduces the decision; keep coverage, mutation, fuzz, and trace artifacts under ignored paths or CI artifacts.

## Require the external SonarQube verdict

When repository scanner properties are owned, set `sonar.qualitygate.wait=true` and a bounded `sonar.qualitygate.timeout` so the scanner cannot report success before the server gate is known. Keep that invocation in the same blocking CI path as the native service checks, and record the analyzed revision plus observed Quality Gate identity/status. Local `gocognit`, `dupl`, coverage, and similar analyzers are complementary preflight signals — never translate a local pass into a SonarQube pass. Missing credentials or unavailable server evidence is `BLOCKED_SETUP`, not local success.
