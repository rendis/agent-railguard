# Architecture decisions

## Acceptance contract

Railguard installs the selected guidance and runs the checks a project declares.
A pass covers those checks, inputs and scope. Use the linked tests to reproduce
each guarantee. Existing promises still apply when a regression test is missing.

### Repository setup

| Railguard guarantees | Tests |
| --- | --- |
| The launcher uses the pinned engine. An explicit `--source` takes precedence over the bundled [catalog](../railguard.yaml). An invalid source blocks the request. | [Launcher](../tests/project/launcher.test.ts), [content sources](../tests/catalog/content-source.test.ts) |
| Detection informs recommendations. Users can select components before a stack exists. The resolver expands dependencies and rejects conflicting selections. | [Recommendations](../tests/recommendation/recommend.test.ts), [resolution](../tests/resolution/resolver.test.ts) |
| Railguard maintains one workflow block in `AGENTS.md` and installs skills for the selected agent tools. | [Instructions](../tests/project/instruction-projector.test.ts), [skill placement](../tests/project/shared-skill-projector.test.ts) |
| The CLI and wizard plan the same changes. Apply rejects stale plans, checks ownership and attempts rollback on failure. Sync and removal preserve unrelated content. | [Wizard](../tests/tui/wizard.test.ts), [transactions](../tests/transaction/mutation-engine.test.ts), [installation and removal](../tests/application/application-flow.test.ts) |
| One configuration can be for the repositories below a folder. It selects from the languages the user names, needs none of their tools in the folder and adds no script. Applying it connects the repositories already checked out below, at any depth and also inside another one, and removing it disconnects them. Neither changes one that has its own configuration, or one that the folder did not check. The result fails when a repository could not be connected, and a connection that cannot be renewed stays. A connection holds only where the configuration is: each commit and push follows the one the folder has at that moment, whatever branch it was on when it was connected, and a hook that a reviewed configuration turns off lets them through. `connect` never disconnects: only `connect --off`, or a removal applied through Railguard, does. A repository counts as connected only when Git confirms that it runs each hook with Railguard's command, and the hooks of a configuration that is not trusted or lost a file are never used. Folders that cannot be read are named. A repository that drops its own configuration, also one for the repositories below it, is connected again. `connect` checks the commits and pushes of one checkout or of all, preserves their other hooks, settings and clones, checks once a repository that has its own hooks, and reports when nothing will check them or which languages no check covers. It also connects the folder's own commits in a new clone. The secret check is recommended for the folder and counts generic guesses in the folder's own commits only. The wizard offers only the scopes that fit the folder and can correct one without removing it, and `init` rejects a folder of repositories configured as one. | [Folder configuration](../tests/cli/shared-policy.test.ts), [connection](../tests/cli/connection.test.ts), [secrets](../tests/verification/secret-guard.test.ts), [wizard](../tests/tui/wizard.test.ts) |
| `status` compares desired selections in `.railguard/project.yaml` and ownership in `.railguard/lock.json` with actual files and Git settings. Missing or edited artifacts surface as drift. | [Observation](../tests/observation/project-observer.test.ts), [reconciliation](../tests/reconciliation/reconciler.test.ts) |

### What verification must prove

These are the four closure criteria. For each affected criterion, exercise a
valid case and a failing one in a temporary repository. Confirm the reason for
failure so a missing tool cannot stand in for a detected violation.

| Criterion | Railguard guarantees | Tests |
| --- | --- | --- |
| 1. Configuration | Each selected check has a matching scope and required inputs. The code that Git does not ignore is in that scope whatever its folder is called, except the dependencies in `vendor` and `node_modules`. A project whose manifest cannot be read blocks its checks instead of looking absent, and a copy of a manifest that a build leaves does not replace the package it came from. Missing prerequisites block verification with recovery instructions, and `doctor` names the tools it knows the selected checks lack. The TypeScript tools of the catalog run only from the project, never from the machine. Standalone CI blocks an outdated script when the project configuration changes. A repository without its own policy uses the nearest [shared policy](guardrails.md#share-one-policy-across-repositories) above it. An exception changes only what it names, for the repositories whose directory has its name and the worktrees of a clone that has it. A command check that does not pass under a shared policy names the inputs and the file where that repository sets its own. Inputs for one project apply to the repositories that have it. A mutation scope that names a folder skips the Go modules without it and says so. A folder that no module has blocks, except in a shared policy, where another repository may have it. The report names both files and the profiles with nothing to check. A shared policy with changes that are not committed, or not in the default branch of its remote, blocks verification. So does a nearer one that stops governing without that review. | [Configuration and recovery](../tests/verification/contract.test.ts), [generated checks](../tests/project/quality-projector.test.ts), [shared policy](../tests/cli/shared-policy.test.ts), [withdrawn policy](../tests/cli/connection.test.ts), [scope](../tests/repository/repository-inventory.test.ts), [projects](../tests/stack/stack-adapter-contract.test.ts), [mutation scope](../tests/verification/go-mutation.test.ts) |
| 2. Git scope | Pre-commit compares the index with HEAD and leaves unrelated edits alone. Pre-push judges outgoing commits whatever their size, without what HEAD already has from the destination's default branch, unless the push is to that branch. A new branch is compared with the closest branch of the destination, which was judged when it was pushed. Change Guard applies configured path, deletion and size rules. Go lint judges the issues the base does not have, on any line of the changed packages. A file above a project also runs its checks, unless the project is in a hidden directory, such as a skill's scripts, and no project of its language holds that file. Hook activation respects foreign settings and worktree boundaries. | [Index](../tests/verification/change-set.test.ts), [hooks](../tests/cli/cli-git-hooks.test.ts), [worktrees](../tests/cli/git-gate-activation.test.ts), [change rules](../tests/verification/change-guard.test.ts), [push](../tests/project/pre-push.test.ts), [history](../tests/verification/secret-guard.test.ts) |
| 3. Evidence | Full local verification and standalone CI use the same service steps and thresholds. Missing reports and contradictions in required evidence block a pass. Service E2E requires a passing test. Ecosystem checks run only in local full verification. | [Reports](../tests/verification/report-readers.test.ts), [Go](../tests/verification/go-check-provider.test.ts), [mutations](../tests/verification/mutation-contract.test.ts), [service and ecosystem](../tests/verification/workflow.test.ts) |
| 4. Execution | Railguard schedules a suite once per verification when the catalog declares equivalence, inputs agree and the replacement runs. It retains distinct commands, race checks and tests for test-only changes. | [Execution plan](../tests/verification/verification-service.test.ts), [native commands](../tests/verification/stack-default-commands.test.ts), [Go onboarding](../tests/docs/go-quickstart.test.ts) |

Use the [command scope](guardrails.md#choose-the-scope) when comparing results.
`check` covers changes by default. Full `verify` adds repository-wide checks.
For criterion 3, check JUnit suite counts against the reported cases and
[coverage](guardrails.md#coverage-and-test-quality) counts against their rows.
Use the scope of each counter. LCOV totals describe one source record. Cobertura
totals cover class rows before filtering. JaCoCo source-file counters for lines
and, when `branch_min` is enabled, branches must match all rows in the file,
even when only changed lines are scored. A new report format or an additional
metric is an extension.

### Delegated responsibilities and exclusions

- **Project and native tools.** The project supplies dependencies, commands,
  test environments and honest reports. Build tools resolve packages, variants
  and dependencies. Runners execute tests and measure coverage. Railguard selects
  the scope and checks the required evidence. It cannot authenticate reports or
  control how often a build tool runs shared dependencies.
- **People and agents.** Skills guide design and test selection. Reviewers judge
  whether assertions prove the requested behavior. Coverage cannot establish
  correctness. Detecting removed assertions inside a file requires review.
  Railguard trusts agents to follow the project's instructions and does not
  supervise their sessions.
- **Linters and coverage.** Change Guard does not read code, so it ignores lint
  suppressions such as `//nolint` and skipped tests. The project's linter decides
  which suppressions are valid. Changed-line coverage reports new code that no
  test ran. Select an assurance profile to run both.
- **Git and CI.** A fresh clone needs `railguard sync --yes` to activate local
  hooks. Skills, local checks and hooks give fast feedback, and none is a final
  authority. CI is an optional extra layer that can run `.railguard/verify.sh`
  with the service's tools and without the Railguard binary. See the
  [security model](security.md) before running project code.

### Classifying findings

| Category | Decision |
| --- | --- |
| Defect | Railguard reproducibly violates an existing guarantee or agreed requirement within its scope. This includes rejecting valid work and accepting invalid work. It blocks closure. |
| Improvement | The contract holds. A simpler or faster implementation would preserve it. Propose separately and wait for agreement. |
| Extension | The proposal adds a guarantee, supported input or policy. Agree on scope and acceptance tests before adopting it. |
| Out of scope | The behavior belongs to a delegated owner or an explicit exclusion. Identify the owner and leave it there. |

If a runner fails and Railguard reports the failure, the project investigates.
If Railguard reports success despite that failure, the defect belongs to Railguard.

## Dependency direction

The engine layers run from `shared` and `domain` through `adapters` and `catalog`,
then `application`, `interaction`, and the CLI and TUI. The boundary check enforces
[import rules](../.dependency-cruiser.cjs). Changes to public formats need corresponding
[schema](../schemas/) and behavior tests on temporary repositories. `pnpm run check`
exercises those contracts, eval structure and the bundled command.
