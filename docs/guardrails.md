# Quality guardrails

You define the expected behavior and the standards for the service. Put project rules
in `AGENTS.md` outside the managed block. Skills guide the agent through writing and
running tests. Verification profiles choose which checks the project can repeat.

## Configure a project

Start with one public behavior. For example, a 10% deduction on a paid order of 50
should leave 45. Exercise the service through its public interface and assert the
result. For a regression, see the test fail for the expected reason, fix the code
and rerun the same test. A missing database or broken build proves nothing about
the calculation.

For a Go module with that service test in `tests/e2e`, put `//go:build e2e` at the
top of its test file. Run the native test first. Then preview the testing skills
and service check from the Git root.

```bash
go test -v -tags=e2e ./tests/e2e/...
railguard status
railguard init --add pack:testing-foundation verification-profile:go-e2e \
  --set 'verification-profile:go-e2e.packages=["./tests/e2e/..."]' \
  --harness codex --plan-only
```

Review the files and Git hooks. Repeat the init command with `--yes` in place of
`--plan-only`, then run `railguard verify`. This example selects only a verify-stage
suite. Add a quality profile for fast checks during development. See the
[Go service example](../README.md#go-service-example) for coverage, architecture and change checks.

Each stack profile needs a matching project. A selected service suite or custom
architecture check needs a runnable command at **every matching root**. Inspect the
defaults in [the catalog](../railguard.yaml). In `.railguard/project.yaml`, selections
set shared inputs and `projects` overrides them by root. Use `.` for the Git root.

For example, this project has one TypeScript app. Its boundary script fails on
forbidden imports and its Playwright script uses the JUnit reporter.

```yaml
schema: railguard/project/v1
targets: [codex]
selections:
  - ref: verification-profile:typescript-e2e
  - ref: verification-profile:architecture
projects:
  apps/web:
    inputs:
      verification-profile:architecture:
        architecture_command: ["pnpm test:boundaries"]
      verification-profile:typescript-e2e:
        e2e_command: ["PLAYWRIGHT_JUNIT_OUTPUT_FILE={reports}/junit.xml pnpm test:e2e"]
```

After editing settings or adding a root, review `railguard sync --plan-only`,
apply with `railguard sync --yes` and run `railguard verify`. Install the project's
pinned tools and dependencies wherever the checks run.

## Share one policy across repositories

A folder that holds checkouts of several repositories can configure Railguard once
for all of them. The folder must itself be a Git repository, and ignore the
checkouts. In a terminal, this asks for the languages, checks, skills and harnesses, and
says what is left to do:

```bash
railguard init --repositories
```

Without a terminal, name them:

```bash
railguard init --repositories go typescript --harness codex claude-code --yes
```

Plain `railguard` offers the same when the folder can hold other repositories. If it was
configured for the folder itself, choose **Configure the repositories below instead of
this folder**: there is no need to remove anything first.

This selects the recommended checks and skills of those languages, and the check of
[secrets](#change-and-secret-checks). The skills are
installed in the folder, for agents that work from it. `.railguard/project.yaml` says
that it governs the repositories below:

```yaml
schema: railguard/project/v1
scope: repositories
targets: [claude-code, codex]
selections:
  - ref: verification-profile:go-quality
  - ref: verification-profile:secret-guard
  - ref: verification-profile:typescript-quality
```

Applying it connects the repositories already checked out below, at any depth, so that their
commits and pushes run the checks. If one cannot be connected, the command says which and
exits 4. Commit the configuration: until then those commits are blocked.
After checking out another one, connect it:

```bash
railguard connect                        # this folder and every repository below it
railguard connect work/payments          # only this one
railguard connect --off work/payments    # before removing the worktree
```

`connect` asks Git whether it will run each hook, and says `NOT connected` when a setting of
yours turns one off or replaces its command. It warns about languages of the repository that no selected check covers
and names the folders it could not read. It does not look inside `node_modules`: name such a
repository to connect it. It keeps its settings in `.git/railguard-hooks` of each checkout. It
needs Git 2.54 or later and does not cover submodules. It affects only that clone or linked
worktree and runs besides the hooks it already has. If the folder's hook is later missing, Git stops
the commit. A connection copies nothing of the configuration, so it never goes stale: each commit
follows the one the folder has then, on whatever branch. While it is missing or not reviewed it
blocks them, and a hook it turns off lets them through. Only `connect --off` and
`railguard remove --all` disconnect them. Applying or removing a configuration does not change the
repositories that have their own: connect those by name. Git does not share
hooks, so run `railguard connect` once in each new clone of the folder.

- `railguard check` and `railguard verify` use this policy in any repository below that
  has no `.railguard/project.yaml`. A repository's own policy always wins, and `connect`
  activates its own hooks in that checkout.
- Each repository runs only the profiles it has code for. The report names the policy
  file and the profiles with nothing to check. The folder's own commits follow the same rule.
- A commit runs the fast checks on its change. A push runs both stages on its change, with the
  coverage of the changed lines if you selected it, because the repositories below may already
  have failures elsewhere. Select `git-gate:pre-push-check` for only the fast checks, or
  `git-gate:pre-push-verify` to check them whole.
- When one repository needs another value, name only that in
  `.railguard/repositories/<directory name of the repository>.yaml`. It inherits the rest,
  also what you add to the folder later. It applies to every checkout with that directory
  name and to every worktree of that clone, so a repository checked out for several cases
  needs only one. Use it when a project has its own commands: the report of a check that
  fails names the inputs and this file.

  ```yaml
  schema: railguard/project/v1
  selections:
    - ref: verification-profile:go-assurance
      inputs:
        other_min: ["50"]
    - ref: verification-profile:change-guard
      disabled: true
  ```

  `projects` does the same for one root of a monorepo. In the folder's own configuration it
  applies to every repository that has that root. Agents, skills and hooks belong to
  the whole folder, so an exception cannot name them. If the value must also hold outside
  this folder, configure Railguard in the repository instead.
- For Go modules that have none, `.golangci.yml` and a `go.mod` that pins the tools can
  live in `.railguard/repositories`. Create the second there with `go mod init tools` and
  `go get -tool <module>@<version>`.
- Nothing is written to the repositories, so there is no `.railguard/verify.sh` for CI.
- The policy must be reviewed, because the repositories never show a change to it.
  Checks stop while `.railguard` in that folder has changes that are not committed
  or, when it has a remote, commits that the remote's default branch does not have.
  Railguard reads the last fetched state and does not contact the remote.

## Choose the scope

| Command | What runs |
| --- | --- |
| `railguard check` | Fast checks on changes since the merge-base with the default branch, including untracked files. |
| `railguard check --staged` | Fast checks using the index. Add `--base HEAD` for the next commit only. |
| `railguard verify --changed` | Both stages on the change. |
| `railguard verify` | Whole-repository checks, applicable change checks and configured local ecosystem tests. |
| `.railguard/verify.sh verify` | Whole-repository service checks without Railguard, for example in CI. |

Use `--base <ref>` to choose a comparison. Fetch missing history if Git cannot
find the merge-base. A change can trigger a whole package or its dependents.
Full verification can uncover existing failures anywhere in the repository.

Profiles enable two hooks by default. In a fresh clone, review and apply sync to
activate them. You can [disable either hook](cli.md#initialize-and-manage) in
the project file. If you use linked checkouts, read [Git worktrees](troubleshooting.md#git-worktrees).

- **Pre-commit** compares the index to HEAD, or checks the entire first commit.
  It skips intent-to-add entries (`git add -N`) until their contents are staged.
  Keep directly changed projects and their dependencies free of unstaged edits.
  With other edits pending, workspace tools run in a temporary checkout of the
  index. Ignored dependencies such as `node_modules` are absent there.
- **Pre-push** verifies a clean, checked-out HEAD against the destination's previous
  tip, together with what HEAD already has from the destination's default branch. Merging
  that branch, or moving another one to a commit of it, is not judged again. A push to
  the default branch is judged by all it changes. Fetch the default branch before you push,
  or what you merged from it counts as yours. Push different commits or different previous tips separately. A new
  branch is compared with the closest branch of the destination: one cut from `develop`
  answers only for its own commits. If that branch moved since your last fetch, the hook
  asks you to fetch it.
  An empty destination receives the entire history. If it already has refs but
  no usable HEAD, set its default branch before pushing a new ref. Deleting a
  ref needs no local check.

## Service and ecosystem tests

Reuse the project's acceptance runner and format. For new public journeys, the
testing skills start with executable Gherkin examples by default. For a frontend,
exercise the running app with Playwright. Prefer isolated real dependencies, then
an official emulator that supports the behavior. Use a simulation only when the
project explicitly configures it and verifies it against a versioned provider
contract. Report setup failures without switching environments.

A service run must pass at least one test. Check the names and skipped cases to
confirm the intended journey actually ran.

- **Go** uses `packages`. Only tests in files selected with `-tags=e2e` and
  excluded without it count. Use distinct names for ordinary and tagged tests.
  Go runs `TestMain(*testing.T)` as a test and `TestMain(*testing.M)` as the suite entry point.
  A parent whose subtests all skipped cannot satisfy the check. An all-skipped
  suite is unavailable and a suite with no tests fails.
- **Other stacks** use `e2e_command` and JUnit XML. Rust requires an explicit
  command. Write reports to the path in the profile. Railguard supplies a fresh
  directory for `{reports}`. An empty suite, including a Node.js suite reported
  as a test case with zero passing tests in the summary, cannot satisfy the check.
- **Cross-repository journeys** can use `ecosystem_command` on the E2E profile.
  Write JUnit XML to `{reports}/junit.xml`. Only local full verification runs
  this separate command.

## Native checks by stack

Select profiles independently. These are the default tools for each stack.

| Stack | Quality | Assurance coverage | Service E2E |
| --- | --- | --- | --- |
| Go | gofmt, vet, tests, race detector, deadcode | Go coverage | Tagged Go tests |
| TypeScript | Prettier, ESLint or Oxlint, TypeScript, Vitest or Jest | Vitest V8, LCOV | Playwright |
| Python | Ruff, mypy, pytest | pytest-cov, Cobertura | pytest on `tests/e2e` |
| Java | Spotless, Maven or Gradle tests | JaCoCo XML, SpotBugs | Failsafe or Gradle `integrationTest` |
| Rust | rustfmt, Clippy, Cargo tests | cargo-llvm-cov, LCOV | Project command |

TypeScript tools come from `node_modules/.bin` up to the repository root, never from the
machine, whose version may differ from CI's. Python tools come from `.venv/bin` first, then
from `PATH`, where CI often installs them. `railguard doctor` names the missing ones.
Java uses the nearest build wrapper when available.
Python 3 reads Cargo metadata. Maven project discovery and JUnit reports need
Python 3.8 or newer. These readers use only the standard library.
Configure plugins and suites in the build. React and accessibility rules depend
on the project's lint and browser tests. `typescript-css` adds Stylelint.
`typescript-dead-code` adds Knip, which finds files, exports and dependencies that
nothing uses. Select it once `knip.json` declares the entry points Knip cannot infer.

The assurance profiles also check dependencies for known vulnerabilities, on a
change to a lockfile, `go.mod` or `pom.xml` and in full runs. Go uses govulncheck and
the other stacks use osv-scanner 2, which needs network access. It reads the nearest
lockfile, so a workspace member also fails for a dependency of its siblings. Accept a
finding in an `osv-scanner.toml` beside the lockfile or `pom.xml`:

```toml
[[IgnoredVulns]]
id = "GHSA-xxxx-xxxx-xxxx"
effectiveUntil = 2027-06-30
reason = "The vulnerable function is never called"
```

`java-assurance` runs SpotBugs and fails on high-confidence bugs in its correctness and
multithreading categories. Style and API-design findings stay out. Maven needs no change
to the pom and uses the plugin version it declares, or the latest one. In Gradle, apply
`com.github.spotbugs` and turn on dependency locking, since without `gradle.lockfile`
there is nothing to scan for vulnerabilities:

```kotlin
import com.github.spotbugs.snom.Confidence

spotbugs {
    reportLevel = Confidence.HIGH
    includeFilter = file("config/spotbugs.xml")
}
dependencyLocking { lockAllConfigurations() }
```

```xml
<!-- config/spotbugs.xml -->
<FindBugsFilter>
  <Match><Bug category="CORRECTNESS,MT_CORRECTNESS"/></Match>
</FindBugsFilter>
```

Default rules vary with each tool. For Python, use Ruff 0.16 or later and add the
families that catch unsafe calls and lost tasks, with `S101` ignored in tests:
`extend-select = ["B", "S", "ASYNC", "RUF006"]`. For Rust, Cargo 1.100 or later
also fails on a dependency the crate never uses.

When `python-e2e` uses its default command, the default pytest and pytest-cov
commands in that project exclude `tests/e2e`. This keeps the service suite out
of the editing loop. If you override a command, separate the suites in your
own runner configuration.

Go quality expands to the module after Go file deletions, dependency changes or
applicable workspace changes. Vet checks tagged code too. Deadcode starts at
programs in `dead_code_roots` and skips modules without a main package. The first
run may fetch the pinned tool. For Go assurance, pin golangci-lint and govulncheck
in the tool module and configure `.golangci.yml`. In changed mode, lint judges the
issues that the base does not have, also when a change makes a function too long or
complex without touching the line that reports it. It needs golangci-lint 2.1 or later. If
the base does not compile from its committed files alone, lint judges only the changed
lines and says how many issues it could not compare. Dependency checks run on changes to
`go.mod` or `go.sum`.

In workspaces, shared build files and dependencies can expand the scope.
A file directly above a project counts as shared, except documentation. For code inside
a hidden directory, such as the scripts of a skill in `.agents/`, the files above that
directory count only when a project of the same language holds them. After changing
settings at the root that such code uses, such as a `ruff.toml`, run full verification.
TypeScript and Python follow declared workspace dependencies. Cargo, Maven and
Gradle use their build graphs. Railguard looks for literal module declarations
in Maven XML, including profiles. Maven resolves the selected reactor and can
rerun shared dependencies across modules.
Use full verification when a relationship is outside these declarations.

### Coverage and test quality

Coverage shows which code ran. A test that calls the refund function and ignores
the result can reach 100% coverage while accepting the wrong amount. Review the
assertions and confirm the test catches a wrong result.

The default floors are 100% in core and 80% elsewhere, judged separately.

- **Go** measures changed lines with statements in changed mode and statements in
  full runs. Set `core_packages` to classify the core. Set `core_cover_packages`
  and `overall_cover_packages` to instrument it and the rest of the service.
  `test_packages` selects tests. An active source with coverage blocks must
  appear in the profile for its scope. In changed mode, successful suites
  selected by `build_tags` can supply missing coverage. Go resolves the package
  patterns. Only a successful build with the same Go build IDs can save a
  repeat run. Full coverage uses the ordinary build.
  For a core under `internal/domain`, set both
  core inputs to `["./internal/domain/..."]`. Adjust the separate
  `go-architecture.core_packages` if selected. Positive floors need measurable
  statements and a positive `core_min` requires them in each core pattern.
  Go supplies no branch data.
- **Other stacks** measure reported lines, limited to changed lines in changed
  mode. Set `core_paths` to identify core code. Full reports must include eligible
  sources even when tests never load them. Use `coverage_exclude` for explicit
  project-relative paths such as declaration-only files the tool cannot measure.
  Optional `branch_min` covers eligible production branches across the project
  even in changed mode.

Python 3 reads LCOV, Cobertura, JaCoCo and JUnit reports. Missing reports or
inconsistent counts can block a pass even when the command succeeds. Nested
JUnit suites may count direct children or descendant cases consistently.
Only passing cases count as evidence. Cobertura line totals and, when enabled, branch
totals must match the class rows before any source filtering. LCOV can combine
separate records for a source. Each record must report a line, branch or
summary counter at most once.

For JaCoCo, Railguard checks each source file's `LINE` counter against all its
line rows. With `branch_min` enabled, it also compares the `BRANCH` counter's
covered and missed counts with the sums of `cb` and `mb` across those rows.
A mismatch fails both local verification and CI. Changed mode still checks
the counters against the entire file.

Optional mutation profiles check whether tests catch edits on changed lines.
Go uses Gremlins, TypeScript uses StrykerJS, Java uses PIT and Rust uses
cargo-mutants. Go also supports whole-package mutation in full verification.
In a repository with several Go modules, `packages` applies to each one. A module
without the folder is skipped, and a folder that no module has blocks the check.
A shared policy skips it, because another repository may have it.
Python has no mutation profile: the maintained tools either pass with surviving
mutants or edit the project's files in place.
Go needs Gremlins v0.9.1 or later pinned as a tool, which requires Go 1.27. Each mutation run uses a temporary
Go build cache, so the first build can take longer. A dry run or pending
mutants cannot establish that the tests killed them.

### Architecture

For Go, `go-architecture` asks `go list` which packages belong to the standard
library. Use `./` in `core_packages` for packages inside the module. Core code
can import other packages in the module only if they also belong to the core.
List permitted import prefixes from other modules in `core_allowed_imports`,
including short paths such as `other/api`.
For project-specific rules, select `architecture` and
supply a boundary test that fails on a forbidden import. Try a known violation
to confirm the rule works. Passing these checks only establishes the dependency
rules you encoded.

## Change and secret checks

`verification-profile:change-guard` accepts `block`, `warn` or `off` per finding
in `finding_policy`.

| Finding | Default | Trigger |
| --- | --- | --- |
| `protected-config` | Block at check | A path in `protected_paths` changes, including additions, moves or mode changes. |
| `test-deleted` | Warn at check | A file matching `test_paths` disappears, moves or changes type. Individual test cases are outside this check. |
| `change-size` | Warn at verify | Added lines outside `test_paths` exceed `max_changed_lines` (400 by default). Exact moves add no lines. See `size_excluded_paths` and `size_excluded_data`. |

The default protected paths cover selected tool settings. Normal edits to
`.railguard/project.yaml` and generated files can be committed. To protect
them too, add their paths to `protected_paths` alongside the [defaults](../railguard.yaml)
you want to keep. A project list replaces the default list. Set
`change-size=block` in `finding_policy` to enforce the size limit.

If Git omits the patch for a modified text file because of
`core.bigFileThreshold` or a `-diff` attribute, Change Guard asks Git for a
text diff of that file against the same base. Only added lines count toward
the limit. New text files count in full. Binary files add no lines.

When the base selects the guard, its rules apply. Components and inputs that the base
names and the current version no longer defines are ignored, so an upgrade can rename
them. An unreadable base policy blocks verification. Initial adoption can add a new project file, generated script and
two managed hooks when the base has no project configuration. Existing protected
files remain protected.

Change Guard compares paths and line counts. It does not detect a skipped test or a
lint suppression inside a file. For Go, `go-assurance` covers both with native tools:
changed-line coverage fails when no other test runs the new code, and golangci-lint
can require a specific linter and a reason through `nolintlint`, as the
[bundled configuration](../skills/configure-go-quality/assets/golangci.yml) does.
A weakened assertion still needs review or mutation testing.

The guard's policy comes from the base of each comparison. Once a commit that relaxes
it becomes the base, later commits follow the relaxed policy. Teams can also
[review policy files](security.md#executing-project-commands) on their Git host.

`verification-profile:secret-guard` scans new and modified lines and commits since
the base. Removing a secret in a later commit leaves the earlier exposure.
History scanning needs Git with `--attr-source` and combined merge diffs.
The size of the commits does not matter: Git's output is read as it arrives.
Incomplete history or an incomplete scan report blocks the check. See [Security](security.md).

- In a repository with code it ignores generic guesses, such as `password: ...`, because
  most of them are test values. In a folder that configures the repositories below, it
  also counts them in the folder's own commits: notes are where a real one gets pasted.
- To accept a false positive, copy its fingerprint from the report to a line of
  `.betterleaksignore` on the default branch. It covers that value in any file.
- Extra rules go in `.betterleaks.toml`, in the
  [Betterleaks 2 format](https://github.com/betterleaks/betterleaks/blob/v2.0.3/docs/v2_migration.md).
  A `.gitleaks.toml` alone blocks the check until its rules are moved. The default rules judge
  the change that renames or removes it. Exceptions by
  commit, file and line, and `.gitleaksignore`, no longer count.
- It recognizes the shape of a secret. A password written in a sentence can pass.

## Whole-repository verification

Commit `.railguard/verify.sh` alongside `.railguard/project.yaml` when profiles
generate whole-repository steps. If you use CI, it can run the script with the
project's tools without installing Railguard. Change and secret guards stay local.

```bash
.railguard/verify.sh check
.railguard/verify.sh verify
.railguard/verify.sh --step go-assurance/coverage@.
```

Use `--step` to diagnose one configured step. The standalone check and verify
commands compare the project file checksum using `sha256sum` or `shasum`.
Even formatting edits can require sync. The script only knows the roots present
when generated. A stale or missing required script blocks local full verification.

Default Vitest and pytest coverage runs can also satisfy the unit test step.
Custom commands or changes without coverage work keep the separate tests. Full
Go coverage can replace the ordinary test step with identical package lists.
Race checks run independently.
