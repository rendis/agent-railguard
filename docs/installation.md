# Installation and updates

Install the command once per machine. Each repository pins its own release
and shares its agent instructions, skills and checks through Git.

## Install or update

Run this in Bash on macOS, Linux or Windows (x64 or arm64). Use Git Bash on
Windows. WSL uses the Linux binary.

```bash
curl -fsSL https://raw.githubusercontent.com/rendis/agent-railguard/main/install.sh | bash
railguard --version
```

The binary includes the engine, catalog and skills. Add `~/.local/bin` to
`PATH` if needed. The installer leaves shell settings alone.

The installer downloads release assets with authenticated `gh`, `curl` or
`wget`. It verifies the binary against `SHA256SUMS` before replacing the
installed command. For public GitHub releases with authenticated `gh`, it
also requires a valid build attestation for the repository. Private releases
and custom download URLs get checksum verification only.

| Installer variable | Purpose |
| --- | --- |
| `RAILGUARD_VERSION` | Exact version without `v`, defaults to `latest` |
| `RAILGUARD_INSTALL_DIR` | Destination, defaults to `~/.local/bin` |
| `RAILGUARD_REPO` | GitHub release repository as `owner/repo` |
| `RAILGUARD_DOWNLOAD_URL` | Trusted base URL for the binary and checksums |

### Windows

Install [Git for Windows](https://git-scm.com/download/win) for the shell
that runs the launcher, hooks and verification script. Set `RAILGUARD_SH`
to the path of `sh.exe` if needed. For PowerShell or cmd, add
`%USERPROFILE%\.local\bin` to your user `Path`.

On Windows, apply records executable permissions in the Git index. This can
stage new managed scripts. Review `git diff --cached` before committing.

## Repository launcher

For a new setup, run `railguard` and follow the [wizard](tui.md). Review and
commit the generated files. In each fresh clone, review the plan and activate
the declared Git hooks locally.

```bash
railguard sync --plan-only
railguard sync --yes
```

The versioned launcher at `.railguard/bin/railguard` runs the pinned engine.
It checks `${XDG_CACHE_HOME:-$HOME/.cache}/railguard/<version>` first, then
looks for that exact version on `PATH`. If needed, it downloads the release,
checks its SHA-256 and caches it. An unavailable engine blocks managed hooks
with [exit 127](troubleshooting.md#engine-not-available-in-a-repository).

Inside a configured repository the global command honors the pin, except for
`update`, `self-update` and `versions`.

## Railguard and CI

CI is an optional extra layer. To use it, prepare the service's native tools and
dependencies there. If your profiles generate `.railguard/verify.sh`, commit it
and run it from the Git root for whole-repository checks.

```bash
.railguard/verify.sh verify
```

CI needs no Railguard installation or access to its releases. Change-only
profiles generate no service script. Cross-repository tests run locally.
See [Quality guardrails](guardrails.md).

## Updating

| Target | Check | Review | Apply |
| --- | --- | --- | --- |
| Repository pin and content | `railguard update --check` | `railguard update --plan-only` | `railguard update --yes` |
| Installed command | `railguard self-update --check` | Read the release notes | `railguard self-update` |

Both commands default to the latest release. Add `--to X.Y.Z` for a specific
version, including an earlier one. Repository updates run the chosen version's
`sync`. Review and commit the changes to share them. Self-update runs the
bundled installer and leaves repository pins intact.

Railguard checks for new releases in the background at most daily and displays
notices on stderr. `CI` or `RAILGUARD_NO_UPDATE_CHECK=1` disables these checks.
See [cached engine versions](cli.md#cached-engine-versions) to manage disk space.

## From a checkout

With Node 24, pnpm 11 and Bun, run `bash install.sh --local` from this checkout
to build and install the current platform's binary. If a cached release has
the same version, use an isolated `XDG_CACHE_HOME` for the test repository
and its Git commands.

Preview catalog and skill changes from the target repository without rebuilding.

```bash
railguard --source /path/to/checkout status --format json
```

## Publishing a release

Merge a `package.json` version bump into `main`. The Release workflow requires
CI on the three systems: it uses the pull request's result when the merge has the
same files, and otherwise runs CI first. It then builds the binaries, attests public
builds and publishes `vX.Y.Z` with `SHA256SUMS`. It creates the tag and skips published versions.
Rerun failed jobs from Actions. An existing tag without a release must point
to the commit being built.
