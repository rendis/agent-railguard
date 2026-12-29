# CLI

Run `railguard` in a terminal to open the [wizard](tui.md). For scripts and agents,
use a subcommand. Subcommands never prompt, except `init --repositories` without languages in
a terminal. Without a subcommand, both stdin and stdout must be terminals or the command exits
with code 2.

## Queries

| Command | What it tells you |
| --- | --- |
| `railguard status` | Detected languages, agent tools, recommendations and differences from the managed configuration |
| `railguard catalog list --type skill` | Available skills |
| `railguard catalog show skill:testing` | What a component does and requires |
| `railguard doctor` | What still needs configuration, and the tools the selected checks need and cannot find |

Use `--cwd <path>` to select the Git root and `--plain` for unstyled text.
`--source <checkout>` selects a local catalog for one invocation. An invalid source
blocks the command. Otherwise Railguard uses its authoring checkout when running
from source or the catalog embedded in the release.

## Initialize and manage

Start with a practice and a check. This example teaches the agent test-driven
development through `AGENTS.md` and skills, and enables Git hooks that check
changes for issues such as edits to protected files.

```bash
railguard init --add skill:testing verification-profile:change-guard --harness codex --plan-only
```

Review the plan, then replace `--plan-only` with `--yes` to apply. Use
`--recommended` to select the recommendations shown by `railguard status`. Component references take
the form `skill:NAME`, `pack:NAME`, `verification-profile:NAME` or `git-gate:NAME`.

On first use, choose one or more targets with `--harness` from `codex`,
`claude-code`, `cursor`, `vscode`, `opencode` and `gemini`. Later `init` calls
keep existing targets and can add more. To drop one, delete it from `targets` in
`.railguard/project.yaml` and sync.

To configure a folder for the repositories checked out below it, use
`init --repositories` with their languages. It connects the ones already there, and
`railguard connect` the ones checked out later. See
[Share one policy across repositories](guardrails.md#share-one-policy-across-repositories).

### Configure inputs

`--set` selects a component directly, even if a pack already includes it.
Supply inputs as JSON arrays of strings. This example narrows the Go test packages.

```bash
railguard init --harness codex --plan-only \
  --set 'verification-profile:go-quality.test_packages=["./cmd/...","./internal/..."]'
```

Exit 4 after apply can mean Railguard saved the selection but still needs an input, or that it
could not connect a repository below. The diagnostics say which. For an input, run
`railguard doctor`, then supply it with `init --set` or edit `.railguard/project.yaml`
and sync.

To exclude a pack member or a default Git hook, set `disabled: true` without inputs
in the project file. For example, use `ref: git-gate:pre-push-verify` to opt out
of the default pre-push check. When one hook is off, its file stays and lets the commit or push
through. A commit that turns pre-commit off is still checked. To restore a default, delete its disabled entry
and sync. Named removal only accepts active, direct selections.
Keep any other selections. Disabling a required dependency blocks the plan with
`resolution.selection.disabled-required`.

```yaml
selections:
  - ref: pack:go-service-foundation
  - ref: verification-profile:change-guard
    disabled: true
```

### Sync or remove

```bash
railguard sync --check          # exit 6 if changes are available
railguard sync --plan-only      # review project content and local hook activation
railguard sync --yes
railguard remove skill:testing --plan-only
railguard remove --all --plan-only
```

Replace `--plan-only` with `--yes` after review. Removal respects ownership and
remaining dependencies. For altered managed files, see [repair](troubleshooting.md#partial-or-drift).

## Verification

```bash
railguard check                         # fast checks on the branch and working tree
railguard check --staged                # branch changes using the index
railguard check --staged --base HEAD    # next commit only
railguard verify --changed              # both stages limited to changes
railguard verify                        # whole repository and applicable change checks
```

Changes start at the merge-base with the default branch or `--base <ref>`.
Working tree checks include untracked files, whatever folder they are in: list generated output
in `.gitignore`. Select verification profiles for
the service's native suites. See [Quality guardrails](guardrails.md) for Git
hook scope, CI and prerequisites.

## Updating

Use `railguard update --check` to check the repository pin, `railguard update --plan-only`
to review and `railguard update --yes` to apply. Use `railguard self-update` for the
global executable. See [Installation and updates](installation.md#updating).

## Cached engine versions

`railguard versions` lists cached engines. Preview removal with
`railguard versions --remove 0.1.1 0.1.10` (exit 6), then add `--yes` to delete.
An uncached version exits with 2. Keep versions needed offline. Removing a cached
engine leaves repository pins intact and can require another download.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Ready, succeeded or unchanged |
| 2 | Invalid input or flag combination |
| 3 | Invalid scope |
| 4 | Missing prerequisite or unavailable release |
| 5 | Plan or operation blocked or rejected |
| 6 | Changes available or cache removal preview |
| 7 | Apply failed, rolled back or needs recovery |
| 8 | Verification failed |
| 70 | Unclassified internal error |
| 130 | Cancelled |

Check `railguard COMMAND --help` for supported formats. `--format json` writes
one result to stdout for scripts and agents. Read `schema`, `verdict`, `exit_code` and diagnostic codes
when present. `check` and `verify` support text and JSON
(`railguard/verification-report/v1`). Inspect individual results for skipped checks.
