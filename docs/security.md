# Security model

## Trust boundaries

**Review a repository before running its commands.** Checks execute project code
with your permissions. The local launcher, hooks, generated script, profile
commands and dependencies all affect what runs. Review skill scripts and any
checkout you supply with `--source` as well.

A repository without its own policy runs the commands of the nearest
[shared policy](guardrails.md#share-one-policy-across-repositories) in a directory
above it. Railguard accepts one only if the directory belongs to the current user
(not checked on Windows), is not a symbolic link and holds the policy its own repository
reviewed: committed and, with a remote, in the default branch as last fetched. This
catches an edit nobody reviewed. It does not stop someone who rewrites that directory's
Git references. The report names the file it used.

Project setup targets the Git root selected by `--cwd`. Railguard checks the
worktree, permissions and Git locks. It never writes inside a submodule or to a
file that Git LFS stores. Inventory
can read regular files to compute fingerprints, including sensitive files such
as `.env` or `.npmrc`. It does not load them as environment variables.

## Preflight, transaction and ownership

Review the plan before applying it. Railguard rechecks the planned conditions,
verifies each write and checks the complete result. On failure or cancellation
it attempts to restore prior contents in reverse order. Recovery uses in-memory
copies. After an interruption or incomplete rollback, inspect `git status` and
local Git configuration, especially `core.hooksPath`, before retrying.

`.railguard/lock.json` records managed artifacts. When Railguard sets
`core.hooksPath`, it records the path in the clone's local `railguard.hooksPath`.
Removal clears the setting only when the ownership record agrees. A matching
path without that record stays in place, including after an older installation.
In `AGENTS.md`,
put your own guidance outside the `railguard:managed:start` and
`railguard:managed:end` markers. Sync can replace the workflow inside them.

## Executing project commands

Railguard gives early feedback. It is not an enforcement boundary, and anyone
can bypass a local hook. A team that wants another layer can run the same
[service checks](guardrails.md#whole-repository-verification) in CI, or require
review of `.railguard/project.yaml`, `.railguard/verify.sh` and the lint and
coverage configuration on its Git host. Change Guard runs only locally. The script's checksum catches stale settings. Anyone who
can edit both files can also replace the checksum or change what runs.

The default hooks require the pinned engine. For pushes containing only new refs,
the pre-push hook reads HEAD from the destination using Git. A write-only remote
cannot supply that comparison. Updates to existing refs use the previous object
IDs supplied by Git.

The secret guard, which is optional in a repository and recommended for a folder of
repositories, downloads pinned Betterleaks from GitHub into the
Railguard tools cache. It checks the archive against a pinned SHA-256 digest and
checks the executable on every use. The binary trusts the public certificate
authorities and those installed in the system, so it also works behind a company proxy that
signs its own certificates. Scanning runs locally with live validation
disabled. Reports hide secret values but can identify files and commits, and give the
SHA-256 of each value as its fingerprint.
Only the base supplies ignore rules. Treat a committed credential as exposed
even if a later commit removes it.

The TypeScript, Python, Java and Rust assurance profiles run the project's
osv-scanner, which sends dependency names and versions to osv.dev and can query
deps.dev. Set `audit_command` to `disabled` if private package names must stay local.

## Launcher and updates

`.railguard/bin/railguard` runs the cached engine for the pinned version or a
matching command on `PATH`. If neither is available, it downloads the release
from GitHub, checks it against the release's `SHA256SUMS` and caches it under
`$XDG_CACHE_HOME/railguard/<version>/` (normally `~/.cache/railguard/<version>/`).
Protect this cache. The launcher executes a cached binary directly.

The background update notice queries GitHub for release metadata when the daily
cache expires. Set `RAILGUARD_NO_UPDATE_CHECK=1` to disable the notice. It is
also disabled in CI. Project commands and missing tool downloads can still
require network access.

## Supply chain

The [release workflow](../.github/workflows/release.yml) takes the version from
`package.json`, requires CI to have passed on the same files and builds the engine
with the catalog and skills embedded. The public release includes build provenance attestations.

For release downloads, [install.sh](../install.sh) and `railguard self-update`
verify the checksum and, with authenticated `gh`, the public release's build
provenance. A custom `RAILGUARD_DOWNLOAD_URL` supplies both the binary and the
checksums and skips provenance verification. Only use a source you trust.

## Reporting issues

Report vulnerabilities privately through GitHub Security Advisories. For other
issues, follow the [privacy and reporting guide](reporting-issues.md).
