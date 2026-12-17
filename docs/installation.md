# Installation and updates

Railguard is a single executable per platform that includes the engine and the project's content
(catalog and skills). It does not require Node.js, pnpm, or any registry.

## Install or update

```bash
curl -fsSL https://raw.githubusercontent.com/rendis/agent-railguard/main/install.sh | bash
```

It needs `curl` or `wget`. With an authenticated `gh` (`gh auth login`), the script downloads the
release through `gh` and also verifies its build provenance.

The script:

1. detects the platform (`darwin`, `linux`, or `windows`, `arm64` or `x64`; WSL counts as Linux; a
   shell under Rosetta on Apple silicon installs the `arm64` binary, and Git Bash on Windows on
   ARM, which runs emulated as x64, also does);
2. downloads with `curl` or `wget` the `railguard-<os>-<arch>` (with `.exe` on Windows) and
   `SHA256SUMS` from the GitHub Release;
3. rejects the installation if the checksum does not match;
4. with an authenticated `gh`, also verifies the build's provenance attestation
   (`gh attestation verify`) and rejects the installation if it does not match the repository.
   Without `gh` it says so and continues with the checksum. Releases before `v0.1.14` were
   published while the repository was private and carry no attestation: install one of them with
   `RAILGUARD_VERSION` from a shell without an authenticated `gh`;
5. atomically replaces `~/.local/bin/railguard` and shows the installed version;
6. warns if the install directory is not on `PATH`. It does not edit shell files.

Once installed, `railguard self-update` updates the global command: it runs this same script,
shipped inside the binary, so every update is verified like the first install. Running the script
again does the same.

### Windows

Railguard runs natively on Windows 10 and 11 (`x64` and `arm64`) and requires
[Git for Windows](https://git-scm.com/download/win): the launcher, the Git hooks, and
`.railguard/verify.sh` are `sh` scripts that run under its Git Bash, and the engine uses that same
`sh.exe` (or whichever `RAILGUARD_SH` points to). Install from Git Bash with the same command; the
binary ends up at `~/.local/bin/railguard.exe`. To use it from PowerShell or cmd too, add
`%USERPROFILE%\.local\bin` to the user `Path`.

Windows does not store a file's execute bit. Because of that, when applying a change on Windows,
Railguard records its scripts (launcher, hooks, `verify.sh`) as executable in the Git index: it
changes the mode of the ones already versioned and adds the new ones to the index, so that on
commit they arrive executable on macOS and Linux.

The end-of-turn hooks and the MCPs of Claude Code, Codex, and Cursor are not verified on native
Windows: their documentation does not state which shell runs a hook or how they launch `npx`.

Available variables:

| Variable | Use |
| --- | --- |
| `RAILGUARD_REPO` | `owner/repo` that publishes the releases |
| `RAILGUARD_VERSION` | exact version without `v`; defaults to `latest` |
| `RAILGUARD_INSTALL_DIR` | destination; defaults to `~/.local/bin` |
| `RAILGUARD_DOWNLOAD_URL` | alternative base URL with a release's assets |

Uninstalling means deleting the binary and, if desired, the content cache:

```bash
rm ~/.local/bin/railguard
rm -rf "${XDG_CACHE_HOME:-$HOME/.cache}/railguard"
```

## In each repository: the launcher

Railguard writes `.railguard/bin/railguard` in every repository it configures, a small, versioned
script that pins the version of the engine that generated it. Hooks and agent instructions call
it, not the global `railguard`, so the whole team uses the same version even if each machine has a
different one installed. It obtains the engine in this order:

1. `~/.cache/railguard/<version>/railguard` (or `$XDG_CACHE_HOME/railguard/...`);
2. a `railguard` on `PATH` of exactly that version, for example the one from `install.sh --local`;
3. the `v<version>` release: it downloads it once with `gh` (or with `curl`/`wget` if the
   repository is public, or from `RAILGUARD_DOWNLOAD_URL`), verifies it against its `SHA256SUMS`,
   and stores it in the cache.

If it cannot obtain it, it explains how to and exits with code `127`; hooks treat this as a
missing engine: they warn and let things continue. It writes only to stderr, so the hooks' stdout
protocol does not change.

A global `railguard` run inside a repository that pins another version, at its root or in any
subdirectory, delegates to the launcher: every command runs with the repository's version, so no
one accidentally rewrites a repository with a different version by mistake. Outside a configured
repository the global version runs. `update`, `issue` and `versions` are the exception: the
global `railguard` runs them, so a repository can be updated even if its pinned version is not
available. `railguard versions` lists the cached engines and removes the ones no repository needs
([CLI](cli.md#cached-engine-versions)).

## Railguard and CI

If the project only checks changes, for example with `change-guard` alone, Railguard
does not generate a CI script. Run `.railguard/bin/railguard verify --changed` locally.

The binary is a local tool: developers, their agents, and hooks use it. The whole-repository checks
in CI do not download it or need access to its releases (the optional [acceptance
gate](#the-acceptance-gate) is the one exception). They run `.railguard/verify.sh verify`, the versioned script
Railguard generates from `.railguard/project.yaml`, so CI and local judge the same rules from a
single definition ([the whole repository](guardrails.md#the-whole-repository-railguardverifysh)).
For example, in GitHub Actions:

```yaml
- run: COVERAGE_PROFILE=coverage.out .railguard/verify.sh verify
```

### The acceptance gate

A script cannot judge a pull request's change or read who approved it. To let a person accept
what an agent asked them to accept by approving the pull request
([accepting a finding](guardrails.md#accepting-a-finding)), add one job that runs the
repository's pinned launcher. It is the only place CI runs the engine, and a job of its own, so
`verify.sh` stays engine-free:

```yaml
name: Railguard gate
on:
  pull_request:
  pull_request_review:
    types: [submitted, dismissed]

permissions:
  contents: read
  pull-requests: read

jobs:
  gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7 # pin by SHA
        with:
          ref: ${{ github.event.pull_request.head.sha }} # an approval applies to the head, not to the merge ref
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/cache@v5 # pin by SHA; optional, keeps the pinned engine and Betterleaks
        with:
          path: ~/.cache/railguard
          key: railguard-${{ hashFiles('.railguard/bin/railguard') }}
      - run: |
          .railguard/bin/railguard gate \
            --pull-request ${{ github.event.pull_request.number }} \
            --base ${{ github.event.pull_request.base.sha }} | tee -a "$GITHUB_STEP_SUMMARY"
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

- **Events.** `pull_request` judges every new head; `pull_request_review` (submitted, dismissed)
  re-runs the gate when the person approves, so one approval turns the check green. A push after
  the approval makes it stale and the gate fails again until they approve the new head.
- **Engine.** The launcher uses the version `.railguard/bin/railguard` pins: from the cache, or the
  release downloaded once with `curl` or `gh` and verified against its `SHA256SUMS`, and
  `secret-guard` fetches the Betterleaks release it pins, verified against its digests. If either
  cannot be obtained the job fails; it never passes unjudged. Go is not needed.
- **Token.** `GITHUB_TOKEN` with `pull-requests: read` reads the reviews. Locally the `gh` login does:
  `railguard gate --pull-request 42` on the pull request's branch.
- **Approvers.** The `approvers` input of `change-guard` and `secret-guard` in
  `.railguard/project.yaml` ([setting](guardrails.md#accepting-a-finding)). They are read from
  the `--base` revision, so the pull request that adds them does not benefit from them.
- **Protect it.** Make the job a required status check of the default branch and put
  `.github/workflows` under code owners: a pull request runs its own copy of the workflow.

## Updating

- **Notice.** At most once a day, in a separate process that never delays or fails the command in
  progress, Railguard checks the latest release (with `gh`, which also reaches a private
  repository) and stores it in `~/.cache/railguard/latest.json`. If it is newer than the
  repository's, every command warns about it on stderr. `AGENTS.md`'s instructions ask the agent
  to tell the user and ask whether they want to update; it never updates without asking. `CI` or
  `RAILGUARD_NO_UPDATE_CHECK=1` disable it.
- **Repository.** `railguard update --check|--plan-only|--yes` moves the repository to the latest
  release (or to an exact one with `--to X.Y.Z`, also backward): that version is obtained the same
  way the launcher does and runs `sync`, which rewrites the launcher with its version and applies
  the content it brings. In text output it ends with the version the launcher pinned before and
  the one it pins now, read back from the launcher, and a link to the changes between them. It is a
  repository change that gets reviewed and shared through Git, so
  the team receives the new version on pull.
- **Global command.** `railguard self-update [--check] [--to X.Y.Z]` replaces the global
  `railguard` with the latest release (or an exact one, also backward). It runs the install script
  the binary ships for that version, which verifies the SHA-256 and, with an authenticated `gh`,
  the build provenance, then replaces the binary atomically; on Windows the running `.exe` is
  renamed to `railguard.exe.old` first, since Windows does not replace a running executable. It
  ends with the version before and after and a link to the changes. Repositories keep the version
  they pin: move each one with `railguard update --yes`. Running the installer again also works.

## From a checkout

To develop the catalog or the engine, with Node 24, pnpm 11, and Bun installed:

```bash
bash install.sh --local
```

Compiles the current platform's binary from the checkout and installs it. To test content
without recompiling, any binary accepts an explicit checkout:

```bash
railguard --source /path/to/checkout
railguard --source /path/to/checkout scan --format json
```

## Publishing a release

1. Update `version` in `package.json` in a pull request, and merge it into `main`.
2. On that push, the `Release` workflow finds that `vX.Y.Z` has no release yet, runs
   `pnpm run check`, builds the platform binaries with `node scripts/build-binaries.mjs` with Bun
   pinned, attests each binary's provenance, and creates the GitHub Release with `SHA256SUMS`,
   tagging `vX.Y.Z` on the commit it built.

Nobody pushes the tag. A push to `main` whose version is already released publishes nothing.
If a run failed, start it again from the Actions tab (**Run workflow** on `main`, or
**Re-run failed jobs**). A `vX.Y.Z` tag that exists without its release must point to the
commit being built, or the run fails: bump the version, or remove the tag.
