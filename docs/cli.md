# CLI

The CLI does not open prompts when a subcommand is used. Without a subcommand it opens the TUI
only if stdin and stdout are TTY; in pipes or agents it exits with code 2 and points to `--help`.

Global options:

- `--cwd <path>`: target Git root; never configures at the global level.
- `--source <path>`: replaces, for this invocation, the content channel with a
  local checkout containing `railguard.yaml`; applies equally to the TUI and subcommands.
- `--plain`: unstyled text, meant for limited terminals.
- `--format text|json|ndjson`: format per command.

`json` writes a single final envelope to stdout. `ndjson` writes ordered events and ends with a
single result. In text mode, progress goes to stderr and the result to stdout.

Content precedence is: `--source`, the authoring checkout when the engine runs from it, and the
content embedded in the binary. An invalid explicit source blocks; it never falls back silently
to another.

## Queries

```bash
railguard scan --format json
railguard status --format json
railguard doctor --format json
railguard catalog list --type skill --format json
railguard catalog show mcp:context7 --format json
```

`scan` detects all Go/Python/TypeScript/Java/Rust units, including monorepos and repositories without
a stack. Zero detections does not block. `status` compares desired, lock, and actual artifacts;
it reports `partial` or drift if something was deleted or altered.

## Initialize and manage

Review recommendations without applying:

```bash
railguard init --recommended --harness codex --plan-only
```

Select components manually, even if the stack did not recommend them:

```bash
railguard init \
  --add skill:tdd mcp:context7 \
  --harness codex claude-code cursor vscode opencode \
  --plan-only
```

Apply the generated plan in the same run:

```bash
railguard init --add pack:go-service-foundation --harness codex --yes
```

Typed inputs use JSON strings:

```bash
railguard init \
  --add verification-profile:go-quality \
  --set 'verification-profile:go-quality.test_packages=["./cmd/...","./internal/..."]' \
  --harness codex --yes
```

`--set` also selects the component directly: an input on a profile that only a pack includes
(`--add pack:go-service-foundation --set 'verification-profile:change-guard.max_changed_lines=["800"]'`)
is kept in `.railguard/project.yaml` next to the pack. A component the catalog does not have blocks
the plan with `resolution.selection.unknown`.

To turn off a component that a pack includes, select it with `disabled: true` (and no inputs) in
`.railguard/project.yaml`, then run `railguard sync --yes`; the pack no longer brings it in:

```yaml
selections:
  - ref: pack:go-service-foundation
  - ref: verification-profile:change-guard
    disabled: true
```

A component that another selected component requires (a `requires` relation, not a pack's
`includes`) cannot be disabled: the plan blocks with `resolution.selection.disabled-required`.

When a plan is blocked, `--out` writes no file; the output lists each diagnostic with its message,
evidence and next step, and says that no plan file was written (exit code `5`).

Modify desired state or targets:

```bash
railguard plan --add mcp:context7 --remove skill:tdd --harness codex cursor
```

Export and apply from separate processes:

```bash
railguard plan --add skill:tdd --harness codex --out /tmp/railguard-plan.json --format json
railguard apply --plan /tmp/railguard-plan.json --yes --format json
```

`--out` must be outside the target repository: writing the plan inside it would change the
fingerprint that plan itself certifies. Apply rebuilds the plan against a fresh scan and blocks
if the repository, catalog, desired state, targets, or inputs changed.

Sync the catalog version and repair drift:

```bash
railguard sync --check
railguard sync --plan-only
railguard sync --yes
railguard repair --plan-only
railguard repair --yes
```

`sync` reconciles skills, configurations, sections, hooks, and repository state with the current
content. To move a repository to a new release, run `railguard update --yes`, which pins that
version and applies its content; to update the global command itself, run `railguard
self-update` ([Installation and updates](installation.md#updating)).

Uninstall selections or everything managed:

```bash
railguard remove skill:tdd --plan-only
railguard remove skill:tdd --yes
railguard remove --all --yes
```

Remove computes the remaining desired state and removes only units whose ownership appears in
the lock or inside managed markers. It does not delete foreign content.

## Verification

```bash
railguard check --changed            # quick checks on the change
railguard check --changed --staged   # only what the next commit holds, as pre-commit runs it
railguard verify --changed           # all checks on the change
railguard verify --changed --base origin/release
railguard verify                     # the whole repository with .railguard/verify.sh, like CI
railguard verify --changed --format json
```

These run the checks of the verification profiles selected in `.railguard/project.yaml`. `check`
runs the fast stage; `verify`, both. With `--changed` the base is the merge-base with the default
branch (`origin/HEAD`, `origin/main`, `main`, or `master`) or the explicit `--base`, and each
check judges only what changed: modified files, new lines, affected packages. Untracked files
count as changes. `--staged` narrows the change to the index, as the `pre-commit` gate runs it:
unstaged edits and untracked files are left out and file content comes from the index; code
tools such as tests still run on the working tree. `--git-hook pre-commit|commit-msg|pre-push`
judges as that Git hook does, and the managed hooks pass it: a profile whose `git_hooks` input
leaves the hook out is reported as skipped (`commit-msg` counts as `pre-commit` there). The commit
gate is two hooks: `pre-commit` leaves `change-integrity` to `commit-msg`, which runs it with
`--commit-message <file>`, the message Git is about to record, so a `Railguard-Justify` trailer in
the commit that carries a change justifies it. Nothing else in that message counts. With no
commits yet, the whole repository is the change. If there are commits but none of those branches
exist (for example, a shallow clone), the result is `blocked`: the change is never compared
against itself. Fetch the default branch with enough history or pass `--base`.

Without `--changed`, Railguard runs the [whole-repository steps](guardrails.md#the-whole-repository-railguardverifysh)
in `.railguard/verify.sh`. When a required script is missing or stale, the result is
`blocked` and `railguard sync --yes` regenerates it. Profiles such as `change-guard`
only check changes. Selecting one of these alone generates no script, so use
`.railguard/bin/railguard verify --changed`.

Each check ends `passed`, `failed`, `skipped`, `unavailable`, or `pending`. `unavailable` indicates
a missing tool or configuration and never counts as passed. `pending` is a finding that a commit
asked a person to accept with a `Railguard-Request` trailer
([accepting a finding](guardrails.md#accepting-a-finding)): the report shows it as `ASK` with the
reason, the verdict is `pending` and the exit code `0`, so no local gate blocks. Exit codes: `0`
passed or pending, `8` some check failed, `4` some check could not run, `5` blocked (for example,
a repository with no selection). The JSON uses the schema `railguard/verification-report/v1`; a
pending result carries `requested`, the request's reason.

With invalid input (unsupported format, empty `--base`, unknown harness in `hook stop`), `check`,
`verify`, and `hook stop` exit with `2` and explain the error on stderr.

### Gate a pull request

```bash
railguard gate --pull-request 42 --base origin/main
railguard gate --pull-request 42 --base "$BASE_SHA" --format json
```

CI's merge gate for findings a person may accept. It runs the `change-integrity`, `change-size`
and `secret-exposure` checks on the pull request's change (the merge-base with `--base`, or with
the default branch) and reads the pull request from GitHub, with `GITHUB_TOKEN` (or `GH_TOKEN`) when
set, which in Actions needs `pull-requests: read`, and with the `gh` login otherwise.
`GITHUB_REPOSITORY` and `GITHUB_API_URL` are honored; without the first, the `origin` remote names
the repository. Nothing is written to GitHub or to the repository.

- A finding that a commit asked a person to accept (`Railguard-Request`) **passes** when an
  approver of its profile (the `approvers` input) approved the pull request's head commit, or an
  earlier commit whose findings for that check include every finding of the head (a rebase keeps an
  approval), and **fails** with `awaiting approval` otherwise.
- A finding that the policy lets pass with a reason passes once a commit of the branch, usually the
  one that carries the change, holds a `Railguard-Justify: <kind>: <reason>` trailer, with no
  approval.
- A finding with no request fails; a person's `Railguard-Allow` trailer still accepts it.
- The checkout must be the pull request's head commit with its full history; any other commit
  blocks the gate (`verification.pull-request.head-mismatch`). Reviews by the author or by a bot,
  approvals of an earlier commit with other findings and approvals by logins that are not
  approvers never count, and the report says which.
- A repository without `change-guard` or `secret-guard` blocks the gate
  (`verification.pull-request.no-profile`) instead of passing it.

Text output ends with `Pull request #N at <head>: approved by <login>` or the missing condition;
the JSON report adds `pull_request` (`number`, `head`, `author`, `approved_by`, `approvers`,
`notes`). Exit codes are those of `verify`: `0` passed, `8` a finding is not accepted, `4` a
check could not run, `5` blocked (head mismatch, pull request unreadable), `2` invalid input.

### Activity report

```bash
railguard report                     # all history and recorded activity
railguard report --since 2026-09-01  # only from that date
railguard report --format json       # schema railguard/activity-report/v1
```

Shows whether the guardrails earn their place in this clone:

- findings accepted with `Railguard-Allow` in commits reachable from `HEAD`, per check and with
  their commit, author, and reason, to verify a person wrote them;
- agent hook activity: end-of-turn hook blocks per check, sessions that ended without verifying,
  actions rejected by rule, and flagged edits, per harness;
- the change a session left unverified, if any.

Hooks record that activity in `railguard/activity.jsonl` in the common Git directory, shared by
the clone's worktrees and never versioned. It stores only check and rule names, no code, paths,
or values, and discards the oldest half once it passes 1 MiB. A `--since` that is not
`YYYY-MM-DD` exits with `2`.

## Updating

```bash
railguard update --check             # is there a newer release?  0 no, 6 yes
railguard update --plan-only         # review the update
railguard update --yes               # pin the new version and apply its content
railguard update --yes --to 0.1.0    # pin an exact version, also an earlier one
```

The chosen version runs `sync`: the change lands in the launcher and in the repository's
content. It exits with `4` if the release cannot be fetched. Each command warns on stderr when a
newer release is available ([Installation](installation.md#updating)).

## Cached engine versions

```bash
railguard versions                               # cached engines, size and marks
railguard versions --remove 0.1.1 0.1.10         # report what would be removed; exits 6
railguard versions --remove 0.1.1 0.1.10 --yes   # remove them
```

Each version a launcher downloads stays in `~/.cache/railguard/<version>`. The list marks the
version this repository pins, the running one, and the latest release. Removing a version that a
repository still pins is safe: its launcher downloads it again on the next command. A version
that is not cached exits with `2`. The wizard offers the same choice under "Manage cached
Railguard versions".

## Report a bug or propose an improvement

```bash
railguard issue bug
railguard issue improvement
```

Prints the guidance, the GitHub template for that type, the Railguard version (and the one the
repository pins, if different), and the platform. It reads nothing else from the repository and
publishes nothing. `railguard issue --check <draft>.md` searches a draft for project and person
data a machine can recognize; it exits with `8` if it finds any. See
[Report a bug or propose an improvement](reporting-issues.md).

## MCP authentication

Installation and OAuth are separate operations. `mcp status/login/logout` delegate to the harness
and never write credentials or global configuration. The certified Atlassian flow, including
guided Cursor and native OpenCode, is in [MCP authentication](mcp-authentication.md).

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Ready, plan ready, applied, no changes, or already initialized |
| 2 | Invalid input or flag combination |
| 3 | Invalid scope |
| 4 | Readiness blocked |
| 5 | Plan/operation blocked or rejected |
| 6 | Updates available (`sync --check`) |
| 7 | Failure, rollback, or incomplete rollback |
| 8 | Verification failed |
| 70 | Unclassified internal error |
| 130 | Cancellation requested by the user |

Agents must decide based on `verdict`, `exit_code`, `diagnostics[].code`, and the versioned
envelope, not on human copy. Every public diagnostic keeps `location` and `evidence`.

`railguard --help` documents `TYPE:NAME` references, the five targets, source precedence,
effects, and exit codes. Each `COMMAND --help` includes flags, examples, and whether the command
mutates. No subcommand opens prompts: review is expressed with `--plan-only`, exported plans, or
explicit `--yes`.
