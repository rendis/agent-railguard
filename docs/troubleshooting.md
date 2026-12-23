# Troubleshooting and recovery

Run `railguard status` to find missing or edited files and `railguard doctor`
to check configuration. Add `--format json` for diagnostic codes, evidence
and next steps. If you suspect a bug, see [Reporting issues](reporting-issues.md).

## Installation

| Symptom | Action |
| --- | --- |
| Command missing | Add `~/.local/bin` or your `RAILGUARD_INSTALL_DIR` to `PATH`. |
| Unsupported platform | Check the [supported systems](installation.md#install-or-update). On Windows use Git Bash. |
| Shell missing on Windows | Set `RAILGUARD_SH` to Git for Windows' `sh.exe`. |
| Download failed | Check connectivity, release access and `RAILGUARD_VERSION` without the `v` prefix. |
| Checksum mismatch | Retry from a trusted release source. Report a repeated mismatch. |
| Build provenance failed | Confirm the release and repository. Use a release with a valid attestation. |

## Engine not available in a repository

Exit 127 means the launcher could neither find nor download the pinned engine.
Managed Git hooks block until it is available. Check release access, authenticate
`gh` if needed or [install](installation.md) that exact version using
`RAILGUARD_VERSION`. The launcher caches verified downloads for offline use.

## Updates

Exit 4 can mean the release lookup failed. `--to X.Y.Z` skips the latest
version lookup. Downloads still need connectivity. If `self-update` exits
with 2 when running from source, use the [installer](installation.md).
A failed download or checksum leaves the installed binary intact.

## Verification blocked

- Select a verification profile with `railguard init` and supply any missing
  inputs. Run `railguard verify` to exercise the tools.
- For inactive hooks in a fresh clone or a stale `.railguard/verify.sh`, review
  `railguard sync --plan-only`, then run `railguard sync --yes`.
- For a partially staged project, stage or stash remaining edits to its inputs
  and dependencies. Other edits can trigger a temporary checkout without
  ignored dependencies. See [Git hook scope](guardrails.md).
- Push the checked-out HEAD from a clean tree. Fetch missing destination history.

## `--changed` blocked

If `verification.change-set.unavailable` reports a missing merge-base, fetch
the default branch and enough history to reach a common ancestor. Use
`--base <ref>` if you intend to compare against another branch.

## Project content

For `catalog.source.unavailable`, check that the explicit `--source` directory
contains a regular `railguard.yaml`. For corrupted embedded content, move the
affected `${XDG_CACHE_HOME:-$HOME/.cache}/railguard/content/<digest>` directory
aside. The next run recreates it.

## `partial` or drift

Review local edits before restoring managed files or sections.

```bash
railguard sync --repair --plan-only
railguard sync --repair --yes
```

Repair preserves text outside managed sections. Malformed, duplicate or nested
markers block repair. Compare with the committed file and resolve ambiguous
markers before retrying.

## `core.hooksPath` already exists

Inspect the existing hook configuration with `git config --show-origin --get core.hooksPath`.
Check this in the affected worktree. A worktree override can hide the setting
in the shared clone, and an absolute path can point at a different checkout.
Compare it with `git config --show-origin --get railguard.hooksPath` to check ownership.
Railguard leaves foreign hooks in place. Keep the existing setup and integrate
the [checks](cli.md#verification) there, or resolve the conflict before replanning.

## Git worktrees

Git normally shares hook settings across a clone. A worktree created later can
inherit the setting and run scripts from its own branch. With multiple checkouts,
Railguard leaves the shared setting in place, including during removal.

For a new activation, use a separate clone or review
[Git's worktree configuration](https://git-scm.com/docs/git-worktree#_configuration_file)
and enable `extensions.worktreeConfig` yourself. Run `railguard sync --plan-only`
in the intended checkout. Railguard records new activations and their ownership
marker together in that worktree. Enabling the extension leaves earlier settings
in their original scope.

A worktree below a folder that [shares its policy](guardrails.md#share-one-policy-across-repositories)
needs none of this: `railguard connect <worktree>` affects that worktree alone.

## Repository changed after review

With `apply.repository.changed`, something edited the repository between the plan and
its apply, so nothing was written. Run the command again and review the new plan.

## Interrupted operation

A failure or cancellation during apply triggers rollback. A killed process can
leave partial changes. For `RECOVERY_REQUIRED`, review the paths listed by
`apply.rollback.incomplete`.

```bash
git status
git diff
git diff --cached
railguard sync --repair --plan-only
```

Preserve unrelated edits. Apply repair only if the plan restores the intended
state. If setup stopped before writing the lock, review affected paths against
the last known good state before retrying setup.

## Uninstalling

Review `railguard remove --all --plan-only`, then run `railguard remove --all --yes`.
Removal uses ownership records and managed markers. If it blocks, inspect the
reported edits before retrying.

To uninstall the global command, delete the installed executable (by default
`~/.local/bin/railguard` or `railguard.exe` on Windows). Manage
[cached versions](cli.md#cached-engine-versions) separately.

## Terminal without styling

Use `railguard status --plain` for text logs or `NO_COLOR=1 railguard` in a terminal.
