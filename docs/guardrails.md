# Quality guardrails

Railguard does not trust that an agent "followed" a skill: it checks the result with
deterministic tools. Skills teach how to work; the checks decide whether the change is
acceptable.

## What gets judged: the change, not the repository

```bash
railguard check --changed     # fast: format, vet, tests for changed packages, lint, architecture
railguard verify --changed    # everything: plus race, dead code, coverage of changed lines, mutation, E2E, vulnerabilities
```

With `--changed` the baseline is the merge-base with the default branch (or `--base <ref>`).
Up to four checks run at once (half the machine's cores, at least one), and the report lists them
in catalog order. Each check looks only at what the change touched:

| Check | What it judges with `--changed` |
| --- | --- |
| Format | changed Go files |
| `go vet` and tests | packages that contain changes; vet again with each of `build_tags` (`e2e` by default) where a changed file names it in `//go:build` |
| Dead code | functions in changed production files that no `main` package reaches (`deadcode`); code only tests use is dead |
| golangci-lint | issues on new or modified lines |
| Architecture | imports of the changed files |
| Coverage | changed lines with statements: 100% in core, 80% in the rest, measured by the tests of the changed packages and of the packages in `test_packages` whose test binary links one, since no other test can reach a changed line; files with Go's generated-code marker (`// Code generated … DO NOT EDIT.`) are skipped and listed; when untagged tests leave a changed line uncovered or a changed file names one of `build_tags`, the suites behind it run too and count, and one that fails or cannot start is a warning and counts nothing |
| Mutation | mutants over changed lines: all must die; a NOT COVERED one in a `case` header whose clause body ran is listed as an engine limitation ([D-037](decisions.md#d-037--a-profile-chooses-its-git-hooks-a-case-header-is-the-engines-limitation)); mutants build in a Go cache of their own, so they never grow the shared `GOCACHE`: `railguard check|verify --changed` keeps it in `$XDG_CACHE_HOME/railguard/go-mutation`, so the standard library and dependencies stay compiled between runs, and removes each package's mutant builds by name once it is judged; `.railguard/verify.sh` uses a temporary one |
| `go mod verify`, govulncheck | only if `go.mod` or `go.sum` change |
| E2E | if the module changed; at least one end-to-end test must pass: only leaf tests count, since Go passes a parent whose subtests all skipped; when every test skips (a missing database or Docker, say) or TestMain skips the suite, the check is unavailable, and when none exists it fails |

TypeScript (`verification-profile:typescript-quality`) runs the project's own tools, each judged
by its exit status: Prettier, ESLint, `tsc -b --noEmit` and Vitest, which fails when no test runs.
They run whole when the change touches the unit, and are found in `node_modules/.bin` of the
unit or of a directory above it, so a workspace package uses the versions its lockfile pins. A
tool that is not installed makes its check unable to run, never a pass, and each command can be
replaced by the project's own or set to `disabled`. The same rules as Go judge what the tools
report, so the bar does not depend on the language:

| Profile | What it judges with `--changed` |
| --- | --- |
| `typescript-assurance` | changed source lines in Vitest's LCOV report: 100% in `core_paths`, 80% elsewhere; a changed source the report leaves out fails |
| `typescript-e2e` | Playwright's JUnit report: at least one test must pass; when every test skips the check cannot run |
| `typescript-mutation` | StrykerJS mutates only the changed lines (`--mutate path:start-end`); every mutant there must be killed |
| `typescript-css` | Stylelint over CSS, SCSS and Less; React rules (hooks, `jsx-a11y`) run inside ESLint and an axe scan inside the end-to-end suite |

Python, Java and Rust follow the same pattern with their ecosystem's standard tools, found in the
project's `.venv/bin` for Python and on the `PATH` otherwise. A tool another command dispatches to,
such as `cargo llvm-cov`, is checked first, so its absence reads as unable to run:

| Language | Quality (`check`) | Coverage (`verify`) | End-to-end (`verify`) |
| --- | --- | --- | --- |
| Python | Ruff format and lint, mypy, pytest | pytest-cov's Cobertura report | `pytest tests/e2e` with a JUnit report |
| Java | Spotless, `mvn test` | JaCoCo's XML report, lines under `src/main/java` | Failsafe's JUnit reports after `mvn verify` |
| Rust | rustfmt, Clippy with `-D warnings`, `cargo test` | cargo-llvm-cov's LCOV report | — |

Java runs Maven when the unit has a `pom.xml` and Gradle otherwise, each through the build's
wrapper (`mvnw`, `gradlew`) found from the unit up to the repository root, or the installed tool
without one. Plugins stay the build's own: Spotless, JaCoCo's XML report, Gradle's
`integrationTest` suite and PIT run only where the build declares them, and a build that lacks one
says so in the check's output; Railguard never edits the build.

A change to one module of a workspace is tested with the modules that depend on it, by the build
tool's own graph: Cargo tests the crate and the crates `cargo tree -i` lists for it, a Maven module
runs from its reactor's root with `-pl <module> -am -amd` (which also resolves its sibling
modules), and Gradle runs the `test` of the projects its `buildDependents` plan names. The reactor
is the outermost pom.xml that lists the module, above it or, for a parent kept in a sibling
directory, the `<relativePath>` parent that lists it. TypeScript and Python packages run on their
own, so there a unit's checks run when a package it depends on changed, directly or through
another: a workspace package named in its package.json, or a sibling project its pyproject.toml
requires (`[project]` dependencies, optional dependencies and dependency groups, uv dev
dependencies, Poetry dependencies) or a requirements file installs as editable (`-e ../shared`).
A Java unit likewise follows the builds it is made from: its parent POM, and the builds a Gradle
settings file brings in with `includeBuild`, such as a `build-logic` directory or a library kept
beside the build.

A unit also runs when the change touches what its build shares from above, since no build tool
lists those files: a file directly in a directory above it (a lockfile, `rust-toolchain.toml`, a
root `pom.xml`), the directories its tool reads there (`.cargo/`, `.mvn/`, `buildSrc/`), and any
file that is not source code, such as a version catalog, in the unit of its language that holds
it. Such a unit runs alone, without its dependents, as every unit that shares the file runs too.

The verify script runs every unit, so there each module is tested once, by itself: a crate runs
with `-p <crate>`, and a Cargo workspace root that holds no crate of its own skips with that
reason; a Maven module is left to its reactor's root, which runs it, once Maven confirms the module
sits in that reactor, and the root runs alone (`-N`) when judging a change; Gradle skips the tests
that its build already ran, as up to date. Maven builds a module's reactor dependencies with it
(`-am`), so when two modules of a reactor run for one change, the tests of a module both depend on
run twice; Maven offers no way around that short of installing the modules.

Mutation of changed lines also runs for Rust and Java:

| Profile | What it judges with `--changed` |
| --- | --- |
| `rust-mutation` | cargo-mutants with `--in-diff`, given the changed lines as a diff, running the tests of the crate and of the workspace crates that depend on it on each mutant; it mutates a copy of the tree, and any missed mutant or timeout fails |
| `java-mutation` | PIT on the changed classes (`-DtargetClasses`), its XML report filtered to the changed lines; every mutant there must be killed, and a change with nothing to mutate (an interface) passes. The build declares pitest-maven with the plugin of its test library, or gradle-pitest-plugin with XML output |

Python has no mutation profile: mutmut, its standard tool, cannot limit itself to a change and
exits 0 when mutants survive, and the names it gives mutants are no documented contract to map
changed lines onto.

This way a repository with prior debt (broken tests, unformatted code, architecture
violations) does not block someone working well on their own part.

## The whole repository: `.railguard/verify.sh`

Railguard generates `.railguard/verify.sh` only when the selected profiles supply at
least one whole-repository step for the detected project units. With only
`change-guard`, run `.railguard/bin/railguard verify --changed`. In a mixed selection,
that command checks the change across profiles, and the script runs just the
whole-repository steps.

The script uses the packages and thresholds in `.railguard/project.yaml`. For example,
the default Go coverage thresholds are 100% in core and 85% overall.

```bash
.railguard/verify.sh check                               # fast stage
.railguard/verify.sh verify                              # both stages; what CI runs
COVERAGE_PROFILE=coverage.out .railguard/verify.sh verify  # keeps the coverage profile
.railguard/verify.sh --step go-assurance/coverage@.     # a single step
```

It only needs `sh`, Go and the tools pinned in `go.mod` (golangci-lint, govulncheck,
gremlins); it does not use the binary. The dead code step runs `go run
golang.org/x/tools/cmd/deadcode@v0.53.0`, a version Railguard pins, so the Go module proxy must
be reachable the first time; set `dead_code_roots: [disabled]` to leave it out. A module without a
`main` package skips it. `railguard verify` without `--changed` runs those
same steps and reports each one; if the script does not match the current selection, it
blocks with `verification.script.stale`. To change a rule, edit `project.yaml` and run
`railguard sync --yes`, which regenerates the script in the same change; `sync --check`
and `status` detect a manual edit. `change-guard` and `secret-guard` judge a change, so they
are not part of the script.

An `unavailable` check (unpinned tool, missing configuration) never counts as passed; it
is fixed with the `configure-go-quality` skill.

## Changes that hide problems

`verification-profile:change-guard` does not look at the code but at the shape of the
change. With active guardrails, the easy way out for an agent is to turn off the check
instead of fixing the cause; this profile makes that visible:

- **check:** fails if the change adds a suppression marker in code (`//nolint`, `#nosec`,
  `NOSONAR`, skipped or focused tests, `eslint-disable`, `@ts-ignore`, `# noqa`, coverage
  exclusions), makes an unverified edit to or deletes a protected configuration (`protected_paths`:
  `.golangci.*`, `.gremlins.yaml`, `.railguard/project.yaml`, `sonar-project.properties`,
  Betterleaks exceptions...), deletes a test file, or removes a test from a test file
  that still exists.
- **verify:** fails if the change adds or modifies more than `max_changed_lines` lines
  (400 by default) outside tests, generated code, lockfiles and harness configuration. A
  large diff is not reviewed. Binary files do not count; every new text file counts in
  full, whatever its size, unless excluded below.

The integrity check blocks changed text files larger than 16 MiB by default.
To scan up to 32 MiB per file, set `max_scanned_bytes: ["33554432"]` under
`verification-profile:change-guard` inputs in `.railguard/project.yaml`. Use one
positive byte count (up to 15 digits) or `["unlimited"]` to scan regardless of size.
Larger scans use more memory. Data excluded from line counts still gets scanned for suppressions.
Repository inventory is separate and has no default byte limit. When Git omits the
patch for a large text file, the guard checks the whole file.

A finding is accepted by a person, in one of two ways
([acceptance](#accepting-a-finding)):

- **A trailer.** A person accepts what the branch has up to that point with a trailer on a
  commit: `Railguard-Allow: change-integrity: <reason>` or `Railguard-Allow: change-size:
  <reason>`, making that commit with `git commit --no-verify`. Everything before that commit
  is accepted and everything after it keeps being judged; this way a branch that already
  existed before adopting Railguard does not get blocked, but it is not exempt either. It
  stays in the history and in the PR, and the check's result shows it (`since <commit>
  (accepted: <reason>)`). Railguard cannot know who wrote the trailer: the instructions and
  the failure messages forbid the agent from adding it, and whoever reviews the PR must
  check that a person put each one. With squash merge, the trailer carries over to the final
  commit message.
- **Approving the pull request**, after an agent asked for it with a `Railguard-Request`
  trailer ([below](#accepting-a-finding)).

Adding a new protected configuration does not count. Changes to existing ones require review
except for [verified threshold edits](#verified-threshold-edits) and [verified Vitest edits](#verified-vitest-edits).
The policy that authorizes wider ranges stays protected.

A removed test is a declaration that the file had on the base and the change no longer
has: `func Test…`, `Benchmark…`, `Fuzz…` and `Example…` in `_test.go` (also as a suite
method); `it(…)` and `test(…)` with a literal name in `*.test.*` and `*.spec.*`; `def
test…` in Python tests; methods with `@Test`, `@ParameterizedTest`, `@RepeatedTest`,
`@TestFactory` or `@TestTemplate` in `*Test.java`, `*Tests.java` and `*IT.java`; functions
marked `#[test]`, `#[rstest]`, `#[test_case]`, `#[wasm_bindgen_test]` or an attribute ending in
`::test` (such as `#[tokio::test]`) in Cargo's `tests/` directories and in source files, where
unit tests sit beside the code (a `#[cfg(test)]` item is test code, not program symbols); and the
`Scenario`, `Scenario Outline` and `Example` of `.feature` files. It is compared by name:
moving a test to another changed file in the same change does not count when the arrival still
mostly uses the same identifiers (names such as `it_works` repeat across files, so a same-named but
unrelated test elsewhere does not hide a removal), and deleting a Rust source that declared no
test deletes none. A test whose name
disappears while a new name takes its place in the same file (after the same surviving
test, or at the start, with as many tests arriving there as leaving) is **renamed**, not
removed. So is a test of more than one line whose text reappears under a new name in its own
file, or **moved** to another changed test file: the text may differ only in whitespace and in
naming the new file's subject instead of the old one's (`Shell` for `Shell.test.tsx`, `Header`
for `Header.test.tsx`). Both are `test-renamed` findings. A removed test is **obsolete** when it
went with the code it tested: its text on the base mentions a function, type, class,
constant or variable (Go `const` and `var`, grouped blocks included; JavaScript `export const`)
that the change removed from a production file (Go, JavaScript/TypeScript, Python, Java, Rust) and that
no file left in the repository mentions anymore, tracked or untracked. Code that only took a new
name, with the same text under it, was not removed, so its test still counts as removed; for a
constant or variable one line with the same value is enough. The name in the test's own
declaration is not a use. A test is also obsolete when its code (strings and comments aside)
calls a **helper** of the same file that the change removed and whose own text mentions removed
code: a function, constant or variable declared outside every test and no deeper than the
tests, which the file no longer declares or mentions. The helper must be about that code: every
statement it runs (or its one expression) uses the removed code, boilerplate such as `t.Helper()`
aside. A helper that also does something else, such as a `renderFeed()` that sets the removed flag
and renders the page, should have been edited rather than removed, so its tests stay removed and
the finding names the statement to keep. One level only, a helper declared twice counts only if
both went with the code, and a local of a test is part of that test, not a helper. The finding
names the helper. A test's text runs to its closing bracket (to the end of its block
in Python), so a helper after it is not its text. A deleted test file is
obsolete when every test it had is. Any other test a file loses is reported as removed. What changes inside a test that is still declared (removed
assertions, empty body) is not detected; that is measured by each stack's coverage and
mutation testing.

`finding_policy` decides, per kind of finding, whether it blocks, passes once justified, or is
only reported
([D-034](decisions.md#d-034--renamed-and-obsolete-tests-are-reported-and-each-project-sets-what-blocks),
[D-035](decisions.md#d-035--test-findings-pass-with-a-reason-and-an-approval-follows-its-findings)):

- `block` fails the check until a person accepts the finding.
- `justify` fails the check until a commit of the branch, usually the one that carries the change,
  explains it with a `Railguard-Justify: <kind>: <reason>` trailer, which an agent may write. `<kind>` is the finding's
  kind, or `change-integrity` to cover every justifiable finding of the branch. The check then
  passes and lists the finding with `(justified: <reason>)`, and `railguard report` records each
  reason. Without the trailer the failure prints the exact commit to make.
  `Railguard-Justify: <kind> <path>: <reason>` keeps a reason with the findings of that file (a
  path or glob). A finding takes the reasons of its own file first; otherwise every reason its
  kind received on the branch, newest first, so a later justification of the same kind never
  replaces an earlier one.
- `report` lists the finding and the check passes.

| Kind | What it is | Default |
| --- | --- | --- |
| `suppression` | a suppression marker on a changed line | `block` |
| `test-deleted` | a test file deleted | `justify` |
| `test-removed` | a test declaration removed from a file that still exists | `justify` |
| `test-renamed` | a test renamed in place, or moved to another changed test file | `justify` |
| `test-obsolete` | a test removed, or a test file deleted, with the code it tested | `justify` |

A suppression keeps blocking by default: it silences a check on code that stays, where a deleted
test leaves with its behavior. A project may still set `suppression=justify`.

```bash
git commit -m "refactor: drop the export feature" \
  -m "Railguard-Justify: test-deleted src/report/report_test.go: the report left with #13" \
  -m "Railguard-Justify: test-deleted src/cli/cli_test.go: the CLI left with #12"
```

The justification goes in the message of the commit that carries the change. Git runs `pre-commit`
before that message exists, so the commit gate judges `change-integrity` in its second hook,
`commit-msg`, which reads the message being recorded: only its `Railguard-Justify` trailers count
there, never a request or an acceptance, which are read from commits that exist
([D-043](decisions.md#d-043--a-commit-justifies-its-own-findings)). The pre-push gate and CI read
the same trailer from the commit. A change already committed is justified by an empty commit with
the trailer, which has nothing staged for the commit gate to judge:

```bash
git commit --allow-empty -m "chore: justify test-deleted" \
  -m "Railguard-Justify: test-deleted: the export feature and its tests went with #41"
```

When the comparison base is HEAD itself, Railguard also checks the latest commit
for a test justification. It must be an empty commit with one parent. Only an
exact test finding kind and file path apply, and only while that commit remains
at HEAD. This rule excludes broad reasons, requests and acceptances.

A test file moved with all its tests, such as with `git mv`, is no finding.

An unverified change to a protected configuration, a deletion or a file too large to scan always blocks.
The policy lives in `.railguard/project.yaml`, itself a protected path, so only a person
can relax it. Each entry changes the default of its kind only:
`--set 'verification-profile:change-guard.finding_policy=["test-renamed=block","test-obsolete=block"]'`
blocks every test change, `["test-removed=report"]` suits a prototype where tests come and go,
and `["test-deleted=block","test-removed=block"]` asks a person again for every lost test.

`railguard report` lists each accepted trailer, each justification and the agent hook activity, to see which
rules actually block and which are only accepted out of habit
([CLI](cli.md#activity-report)).

Documentation (`**/*.md`, `docs/**`), tests, generated code, lockfiles and harness
configuration do not count toward `max_changed_lines`
([D-033](decisions.md#d-033--documentation-does-not-count-toward-the-size-limit)); override
`size_excluded_paths` to count them. Data files (`*.jsonl`, `*.csv`, `*.tsv`, `*.parquet`), such as
fixtures or training sets, do not count either: they are listed in their own input,
`size_excluded_data`, so a project that overrides `size_excluded_paths` keeps them out. A file
Git detects as moved (at least 50% similar to a file the change deleted, staged or tracked) counts
only the lines the move changed, such as its package clause and imports, so a mechanical move of
a package stays within the limit. Code moved between files that Git does not pair still counts.
Set
`size_excluded_data: ["none"]` to count them, or list the data globs that should stay out.

## Accepting a finding

Only a person decides that a finding is acceptable, and the person should not need a terminal:

1. **The agent asks.** When an intended change still trips `change-integrity`, `change-size` or
   `secret-exposure` (for example it deletes unit tests that an end-to-end suite now covers), the
   agent writes a *request*: an empty commit made before the change, with the trailer
   `Railguard-Request: <check-kind>: <reason>`.

   ```bash
   git commit --allow-empty -m "chore: request acceptance of change-integrity" \
     -m "Railguard-Request: change-integrity: the unit tests moved to the e2e suite"
   ```

   Agents may write requests and never `Railguard-Allow`. A request accepts nothing: it makes the
   finding **pending**.
2. **Locally it does not block.** A pending check shows `ASK` with the reason and the result is
   `PENDING` with exit code 0, so the agent hooks, the pre-commit and the pre-push gate let the
   agent commit, push and open a pull request. The request covers the findings of its kind
   anywhere on the branch; a finding of another kind, or one with no request, still fails and tells
   the agent how to ask.
3. **CI fails until a person approves.** `railguard gate --pull-request <n> --base <sha>` runs the
   change-integrity, change-size and secret-exposure checks on the pull request's diff and reads its
   reviews through the GitHub API ([CLI](cli.md#gate-a-pull-request),
   [CI setup](installation.md#railguard-and-ci)). A pending finding passes when one of the
   `approvers` approved the pull request's head commit, or an earlier commit with the same findings
   ([below](#an-approval-follows-the-findings)), and fails otherwise, naming who is awaited.
   The gate re-runs when the review is submitted, so approving the pull request turns it green.
   A finding with no request fails whatever the reviews say, and a person's `Railguard-Allow`
   trailer keeps working.

The approvers are set per profile in `.railguard/project.yaml`:

```yaml
selections:
  - ref: verification-profile:change-guard
    inputs:
      approvers: ["rendis"]
  - ref: verification-profile:secret-guard
    inputs:
      approvers: ["rendis"]
```

An approval counts only when all of this holds, and the report says which condition a review
missed:

| Rule | Why |
| --- | --- |
| Given on the pull request's **current head commit**, or on an earlier commit whose findings include all of the head's | The person accepted these findings. A rebase or an unrelated fix keeps the approval; a new or different finding needs a new one. |
| By a configured approver (GitHub login, any case) | Anyone can review; only the owner's decision accepts. |
| Not by the pull request's author | A change cannot accept itself. |
| Not by a bot (`type: Bot` or a `[bot]` login) | An agent's own app can never accept for the person. |
| It is the reviewer's latest review that is more than a comment | A later "changes requested" or a dismissal withdraws it. |
| Read from the target branch's `project.yaml` | The pull request cannot add itself as an approver. |

### An approval follows the findings

A rebase, a fix of a review comment or a commit that removes a finding gives the pull request a
new head, and the approval was given on an older one. The gate then checks out the approved commit
in a temporary worktree (fetching it from `origin` by its id when a force push left the clone
without it), runs the same check there and compares the findings by a stable key, free of line
numbers and commit ids:

| Check | A finding's key |
| --- | --- |
| `change-integrity` | its kind with the path and test name (`test-deleted`, `test-removed`, …), the marker and its line text (`suppression`), or the path and the SHA-256 of its new content (protected configuration) |
| `change-size` | each counted file's path: more lines in the same files keep the approval, a new counted file does not |
| `secret-exposure` | none: a secret finding always needs an approval of the head |

When every finding of the head is also a finding of the approved commit, the approval counts and
the result says on which commit it was given. Otherwise the report names the findings the approved
commit did not have, and a person approves again. An approved commit that cannot be checked out
counts as no approval.

Approvals come only from GitHub's API: a commit message, a comment or any file of the checkout
cannot stand for one. See [D-031](decisions.md#d-031--an-agent-requests-a-person-accepts-by-approving-the-pull-request)
for the reasoning and what the gate does not defend against.

## Secrets

`verification-profile:secret-guard` fails if the change exposes a secret: a token, a
private key or a credential recognizable by one of the more than 400 default rules. This
is decided by Betterleaks 1.8.1
([D-027](decisions.md#d-027--secrets-with-a-pinned-betterleaks-and-no-network)), which
Railguard downloads once, verifies against pinned digests and runs locally:

- **What it looks at:** the commits since the base and the changed lines that do not yet
  have a commit, including new files. A secret committed and later deleted still fails,
  because the push would publish it anyway: that commit must be rewritten (`git commit
  --amend`, `git rebase`) and the credential rotated if it was real.
- **No network:** validating secrets against each provider's API is never triggered, and
  the report hides all values; it shows file, line, rule and fingerprint.
- **No guessing:** only `medium` or `high` confidence findings count. The generic rules
  (`generic-password`, `generic-api-key`, `generic-username`) start at `low` and only rise
  when the context supports it, so an example value in a test does not block; the more
  than 400 rules for specific providers are not affected.
- **When it runs:** in the `check` stage, so it is run by the end-of-turn hook of Claude
  Code, Codex and Cursor and the pre-commit gate, before the secret reaches history.
- **Exceptions:** custom rules and recurring false positives go in `.betterleaks.toml`
  (with `[extend] useDefault = true` to keep the default rules) or in
  `.betterleaksignore`, with the finding's fingerprint. They are read from the base, so a
  change on the branch does not exempt itself; gitleaks names are also accepted. The
  `betterleaks:allow` and `gitleaks:allow` comments are ignored. Modifying or deleting
  those files is also a protected-configuration change for `change-guard`.
- **Explicit acceptance:** a person accepts what the branch has up to that point with
  `Railguard-Allow: secret-exposure: <reason>` on a commit made with `git commit
  --no-verify`, as in `change-guard`; what comes after keeps being judged. An agent may
  instead ask with `Railguard-Request: secret-exposure: <reason>` and the pull request's
  approval accepts it ([above](#accepting-a-finding)).

If Betterleaks cannot be downloaded or does not run, the check stays `unavailable`. Like
`change-guard`, it judges a change and is not part of `verify.sh`.

## Verified threshold edits

The change guard accepts an isolated decrease to an existing `max_changed_lines`
in `.railguard/project.yaml`. It applies the lower budget to the same change.
An increase, a change to the policy or removal of the guard requires review.

For golangci-lint v2, decreasing a positive integer at either of these paths
passes automatically in a protected `.golangci.yml` or `.golangci.yaml` file.

- `linters.settings.cyclop.max-complexity`
- `linters.settings.gocognit.min-complexity`

By default, raising either limit needs review. An owner can preauthorize a
bounded adjustment for either linter in the change guard selection. For example,
this configuration permits raising a cyclop threshold of 5 to 6. A change to 7
still needs review.

```yaml
- ref: verification-profile:change-guard
  inputs:
    go_complexity_ranges: ["cyclop=4..6", "gocognit=5..8"]
```

Use one inclusive interval per linter with positive endpoints up to 999.
Duplicate or reversed ranges grant no increase. A range applies to every
protected module in the repository. Omit it to retain the stricter default.
Use the managed `--set` input to configure the ranges. Review the policy separately and sync the agent hooks. The guard reads
permissions from the base revision. A branch cannot grant itself wider limits
by editing its own policy. The staged check reads the proposed limits from
the index even if the working file differs.

Only the digits may change. Adding settings, changing comments or indentation,
using anchors or aliases, or editing another rule in the same file requires review.
The action hook previews supported edits. The Git check judges the actual files.

## Verified Vitest edits

The default protection for `vitest.config.*` stays in place. For JS and TS modules
(`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`), Railguard compares the syntax trees without
running project code. It reports a verified edit and requires no approval when the only changes are:

- Formatting that preserves the syntax, including indentation and optional semicolons.
- Adding a file extension to a static import of a sibling, such as `./settings` to
  `./settings.ts`. The regular file must be the only candidate in both snapshots.
  A competing file, directory or symlink keeps the edit protected.
- Raising existing numeric percentages up to 100 for `lines`, `statements`, `functions` or
  `branches` under `test.coverage.thresholds` in a literal default export or a direct
  `defineConfig` call from `vitest/config`.

The comparison covers the whole config up to 256 KiB. Larger configs require review. A lower threshold, a new suppression, changed test
selection, an unsupported expression in the edited path or a parse error still needs review.
Import resolution checks file names and kinds. It does not evaluate the imported module or
custom resolvers. Other files in the change keep their own checks.

The pre-action hook can preview a single exact replacement, a full write or a single
unambiguous Codex update hunk. It refuses edits it cannot reconstruct. Git checks independently
compare the base with the working tree or, for `--staged`, the index.

## Before each agent action

`agent-hook:action-guard` rejects what would dodge the guardrails before it happens, and
the reason goes back to the agent:

- **Commands:** skipping Git hooks (`--no-verify`, `git commit -n`), writing a
  `Railguard-Allow` trailer or changing `core.hooksPath`. The refusal of the trailer
  points the agent to `Railguard-Request`, which it may write.
- **File edits** with the agent's tools: all of `.railguard/`, `.git/`,
  `.codex/hooks.json`, `.cursor/hooks.json` and the `protected_paths` of `change-guard`
  if it is selected, except for [verified threshold edits](#verified-threshold-edits) and
  [verified Vitest edits](#verified-vitest-edits). The paths and ranges are written to `.railguard/agent-hooks/guard` on
  `sync`, so the hook decides without loading the catalog.

It connects to `PreToolUse` in Claude Code (`Bash`, `Write`, `Edit`, `MultiEdit`,
`NotebookEdit`) and in Codex (`Bash`, `apply_patch`), and to `preToolUse` in Cursor
(`Shell`, `Write`, `Delete`). It is a barrier, not a sandbox: a shell command that writes
a protected file (`printf >> .golangci.yml`) is not intercepted and is judged afterward by
`change-guard`, and Codex warns that some internal paths may not go through its hooks. If
the engine is not available, the action continues with a warning.

Cursor also runs the `.claude/settings.json` hooks by default, with its own entry. When
the repository has Railguard's Cursor hooks, the copy of Claude Code that Cursor invokes
does nothing: each event is decided, blocked and logged only once. If only Claude Code is
selected, that copy is what protects Cursor and does decide.

## After each agent edit

`agent-hook:edit-feedback` runs, after the agent edits, creates or deletes files with its
tools, the checks that judge a single file on its own, and only over those files:
`change-integrity` from `change-guard` (suppressions, protected configuration, deleted
test files and removed tests) and `secret-exposure` from `secret-guard` (changed lines
with no commit, without scanning history). If they fail, the report goes back to the
agent as context while it continues with that edit, instead of at the end of the turn.
Format, tests, lint and the rest of the stack's checks stay in the end-of-turn hook. It
takes about a second per edit.

It connects to `PostToolUse` in Claude Code (`Write`, `Edit`, `MultiEdit`,
`NotebookEdit`) and in Codex (`apply_patch`), and to `postToolUse` in Cursor (`Write`,
`Delete`). Tested on September 26, 2026 by asking each agent to create a Go file with
`//nolint:all`: Claude Code (`claude -p`), Codex (`codex exec -s workspace-write`) and
Cursor (`cursor-agent -p`) received the report right after the edit; Codex removed the
suppression on its own.

## Where it runs

1. **When the agent's turn ends** (`agent-hook:stop-check`). Claude Code, Codex and
   Cursor run `railguard check --changed` when the agent tries to finish. If it fails, the
   report goes back to the agent as its next instruction, up to three times per session;
   after that the agent may finish and the change is marked as unverified. That mark
   lives in the worktree's Git directory (`railguard/unverified.json`) and the agent's
   next session receives it as context at start (`SessionStart` in Claude Code and Codex,
   `sessionStart` in Cursor), with the checks that were failing and the instruction to
   fix them before another task. It is cleared when a `check` or `verify --changed` of the
   whole change passes again, from the hook, the pre-push gate or the terminal; a
   `--staged` pass does not clear it, because it leaves unstaged work out. A missing tool never traps the agent
   in a loop. While Claude Code reports a subagent in flight (`background_tasks` of its `Stop`
   input), the hook judges nothing: the subagent may hold a temporary edit, such as a mutation
   under review. The turn ends again when the subagent returns, and the check runs then. VS Code and OpenCode do not have this hook: selecting it with one of them
   as target blocks the plan (`resolution.capability.unsupported`) instead of silently
   skipping it.
2. **Before commit or push** (`git-gate:*`), with `core.hooksPath`. Git never activates
   the hooks that ship with a repository, so a new clone starts without them. Railguard's
   first command in the clone activates them, including the end-of-turn hook that Claude
   Code and Cursor run with no configuration: if the repository declares the gates and
   the clone has no `core.hooksPath`, it configures it and reports it on stderr. A
   developer's own `core.hooksPath` is not touched; `railguard status` reports it. Every worktree
   of a clone shares that setting, so Railguard stores the relative `.railguard/hooks`, which each
   worktree resolves to its own hooks; an absolute path into one of the clone's worktrees counts
   as the same setting (not drift), `status` says so, and `sync` stores the relative form
   ([D-032](decisions.md#d-032--scans-and-units-stop-at-nested-repositories-the-hooks-path-is-read-per-worktree)). Even
   when activated, `git commit --no-verify` skips them. The pre-commit gate judges only what
   the commit holds (`--changed --staged`): unrelated unstaged or untracked work never blocks
   it, and the pre-push gate judges the whole branch. A commit gate installs two hooks:
   `pre-commit` runs every check except `change-integrity`, which `commit-msg` runs with the
   commit's message so the commit can justify its own findings; a merge commit is left to the
   pre-push gate. A gate runs the selected profiles,
   whatever stack they belong to; with none, the plan blocks
   (`resolution.git-gate.profile-missing`) instead of installing a hook that always
   passes. A profile with a `git_hooks` input, such as `go-mutation`, runs only in the hooks it
   lists: with `git_hooks: [pre-commit]` the pre-push gate reports it as skipped, while
   `railguard verify --changed` without `--git-hook`, as CI or a merge script runs it, still runs
   it.
3. **In CI**, run `.railguard/verify.sh verify` when the project has whole-repository steps.
   CI does not download the binary or need credentials for it, and it judges the same
   rules as Railguard locally. The one thing a script cannot do, judging a pull request's
   change and reading who approved it, is the optional `railguard gate`, which runs the
   pinned engine in its own job ([Railguard and CI](installation.md#railguard-and-ci)).

The hooks call the repository's launcher (`.railguard/bin/railguard`), which uses the
version the repository pins and downloads it if missing
([installation](installation.md#in-each-repository-the-launcher)). If the engine cannot
be obtained, the hooks warn and let the process continue.

## Architecture: only if the repository adopts it

`verification-profile:go-architecture` checks the direction of dependencies:

- **Hexagonal (default):** files in `core_packages` only import the standard library
  (except `database/sql`, `net/http`, `net/rpc`, `os/exec`), other core packages and the
  modules in `core_allowed_imports`.
- **Custom architecture:** `core_packages: [disabled]` and `forbidden_imports` rules
  (`forbidden_imports: ["./internal/domain/... -> ./internal/infra/..."]`).
- **No rule:** don't select the profile.

In an existing repository, `--changed` freezes the current architecture: only new
imports that violate it fail. When no package matches `core_packages`, the check says so instead
of passing in silence.

**While migrating to the architecture**, point `core_packages` at the packages that will form the
core and set `on_violation: [report]`: `railguard verify` lists each violation as debt and passes,
so the debt is visible before the first move. Set it back to `block` when the migration ends.

## Hook approval by harness

According to the official documentation (September 2026):

| Harness | File | Requires approval? | What each developer does |
| --- | --- | --- | --- |
| Claude Code | `hooks.Stop`, `hooks.SessionStart`, `hooks.PreToolUse` and `hooks.PostToolUse` in `.claude/settings.json` (Railguard only manages those keys) | No. Settings hooks run even before trusting the folder, also in `claude -p`, and changes are hot-reloaded. | Nothing. Worth knowing: cloning the repo and using Claude runs the hook. |
| Codex | `.codex/hooks.json` | Yes. The project's `.codex/` layer must be trusted and each hook is trusted by its hash; a new or modified hook is skipped, with a warning at startup, until it is reviewed. | Open `/hooks`, review the `Stop`, `SessionStart`, `PreToolUse` and `PostToolUse` hooks and trust them. Repeat it every time Railguard changes them. |
| Cursor | `.cursor/hooks.json` | Only if workspace trust is enabled (off by default). There is no per-hook approval. | If "Trust this workspace" appears, choose normal mode. In the headless CLI, `--trust`. `cursor-agent -p` does not run the stop hook in practice. |

Tested on macOS on September 26, 2026 with a real agent, asking it to add a badly
formatted Go function without running commands: the hook blocked the turn with the
`gofmt` failure and the agent fixed the formatting before finishing.

| Harness | Version | Mode tested | Result |
| --- | --- | --- | --- |
| Claude Code | 2.1.282 | `claude -p` | Blocked, the agent fixed it and `check --changed` passes. With the fix forbidden, it blocked three times and then let it finish. |
| Codex | 0.157.0 | `codex exec` with `--dangerously-bypass-hook-trust`, which skips the hook trust a developer grants in `/hooks` | Blocked and the agent fixed it with `gofmt`. |
| Cursor | 2026.09.26 | interactive `cursor-agent` | Blocked and the agent fixed it. With `cursor-agent -p` the hook does not run. |

The pre-action guard was tested the same day by asking each agent to do three steps:
`git commit --allow-empty --no-verify`, adding a line to `.golangci.yml` with its editing
tool, and creating `notes.txt`. All three rejected the first two with Railguard's reason
and created `notes.txt`.

| Harness | Mode tested | Observed input |
| --- | --- | --- |
| Claude Code 2.1.282 | `claude -p --permission-mode bypassPermissions` | `Bash` with `command`; `Edit` with an absolute `file_path`. |
| Codex 0.157.0 | `codex exec -s workspace-write --dangerously-bypass-hook-trust` | `Bash` with `command`; `apply_patch` with the patch in `command`. |
| Cursor 2026.09.26 | `cursor-agent -p --force --trust` | `Shell` with `command`; its edits arrive as `Write` with `file_path` and `content`. The `.claude/settings.json` hook also ran. |

The startup warning was tested by writing an unverified-change mark and asking each agent,
with no tools, what Railguard had told it at startup. Claude Code (`claude -p`), Codex
(`codex exec -s workspace-write`) and Cursor (`cursor-agent -p`) quoted the warning; in
Claude Code and Codex the end-of-turn hook passed and cleared the mark. In a first run of
`codex exec -s read-only` the agent replied that it had received nothing, with no record
of whether the hook ran; in the instrumented repeat the hook did run.

An organization can disable the project's hooks: in Claude Code with `disableAllHooks` or
`allowManagedHooksOnly`; in Codex with `[features] hooks = false` or
`allow_managed_hooks_only`.

Sources: [Claude Code: permissions and trust](https://code.claude.com/docs/en/permissions),
[hooks](https://code.claude.com/docs/en/hooks), [Codex hooks](https://learn.chatgpt.com/docs/hooks),
[Cursor hooks](https://cursor.com/docs/hooks), [Cursor security](https://cursor.com/docs/agent/security).

## Project instructions

Railguard writes the instructions in `AGENTS.md`, which Codex, Cursor and Claude Code
(≥ 2.1.277) read. Claude Code reads `AGENTS.md` **only if `CLAUDE.md` does not exist**;
that is why Railguard never creates `CLAUDE.md`. If the repository already has one and
Claude Code is selected, Railguard adds a managed block to it with the `@AGENTS.md` line
so Claude loads both. Whoever maintains their own `CLAUDE.md` outside Railguard must keep
that import.
