# Go Review Workflow

Record the commit or comparison base and the exact worktree changes. For a baseline, name the audited paths. Read project instructions, specifications, acceptance criteria, exclusions and tests before judging the implementation.

## Match evidence to the claim

- Reuse a result only for the same snapshot, configuration, command and scope. For missing evidence run the appropriate project command without editing the checkout. Use `railguard check` for changes and `railguard verify` for the full gate when configured. Record command, version, scope, exit code and artifact. A failed producer invalidates its partial output.
- Check readiness separately. A ready setup can still lack tools or have failing tests. An incorrect scope or missing required command is a configuration fault. A working check that reveals a missing fuzz test or journey exposes a behavioral gap.
- Match the fresh coverage profile to the module, tags, `coverpkg` and owning test packages. A passing percentage cannot close a gap. Use the project's reports first.
- Before reporting a missing mutation oracle, search the test corpus by behavior, boundary, error and outcome. Read matching tests and run the narrow named case if unrelated setup blocks a package run. An engine unable to instrument an expression says nothing about the test's sensitivity.

## Challenge findings

When possible, give an independent reviewer just the specification, baseline, diff and gate results. Otherwise reconstruct assumptions from those inputs. For each finding, verify the line and observable impact, seek a counterexample in the tests or contract and identify the smallest correction and how to verify it. Drop preferences and out-of-scope changes.
