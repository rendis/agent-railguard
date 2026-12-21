# <img src="docs/guide/assets/railguard.svg" width="36" alt=""> Railguard

**Guide your agent. Verify the code.**

Railguard is a local CLI for teams that write code with agents. Keep your working
agreement in `AGENTS.md`, give agents skills for the tasks they do, and run
your project's own tests and quality checks from the terminal, Git and CI.

[Watch the 18-second demo](https://rendis.github.io/agent-railguard/#demo) ·
[Guía en español](https://rendis.github.io/agent-railguard/?lang=es) ·
[Documentation](#documentation) · [MIT](LICENSE)

## Get started

Install once with Bash on macOS or Linux, or Git Bash on Windows.
See [installation and updates](docs/installation.md) for release verification and local builds.

```bash
curl -fsSL https://raw.githubusercontent.com/rendis/agent-railguard/main/install.sh | bash
```

From the Git root, run `railguard` for the [interactive wizard](docs/tui.md).
Or inspect the detected languages and preview the recommended setup for your agent.

```bash
railguard status
railguard init --recommended --harness codex --plan-only
```

Choose one or more of `codex`, `claude-code`, `gemini`, `cursor`, `vscode` and
`opencode`. Review the files, checks and Git hooks. Replace `--plan-only` with
`--yes` to apply. Run `railguard doctor` to find missing inputs. If `check` or
`verify` reports `verification.project.uninitialized`, [initialize the repository with a profile](docs/cli.md#initialize-and-manage).

Installing only skills gives the agent guidance without enabling Git hooks. Verification
profiles select the checks and enable Git hooks by default. For linked worktrees,
review [hook isolation](docs/troubleshooting.md#git-worktrees) before applying. Packs combine these
choices for Go, TypeScript, Python, Java and Rust. In a monorepo you can
[set inputs per project](docs/guardrails.md#configure-a-project), even when two
services use the same language.

## From a requirement to a passing test

A customer paid 50. After a 10% fee the refund should be 45. Ask your agent to
write that example first, reproduce the incorrect refund of 50, fix the calculation
and rerun the same test. The [demo](https://rendis.github.io/agent-railguard/#demo)
shows the failure and the change in Go.

| When | What runs |
| --- | --- |
| While editing | `railguard check` runs fast checks on the changes. |
| Before delivery | `railguard verify` runs whole-repository checks, applicable change checks and any configured local ecosystem tests. |
| With Git hooks enabled | Pre-commit checks the staged changes. Pre-push verifies a clean HEAD against the destination. |
| In service CI | When generated, `.railguard/verify.sh verify` runs native service checks without downloading Railguard. |

Railguard never calls a model or intercepts agent actions. A ready setup means
the inputs are in place. Run the checks to find out whether the code passes.
Your team still decides whether the examples describe the right behavior and
whether the tests would catch a regression.

## Go service example

Prepare the service's native tools first. Pin `golangci-lint` and `govulncheck`
in `go.mod`, configure `.golangci.yml` and tag the service tests with
`//go:build e2e`. The [Go setup skill](skills/configure-go-quality/SKILL.md)
walks an agent through the prerequisites.

```bash
railguard init --add pack:go-service-foundation verification-profile:go-assurance verification-profile:go-e2e \
  --set 'verification-profile:go-e2e.packages=["./tests/e2e/..."]' \
  --harness claude-code codex --plan-only
```

The pack adds skills, Go quality, architecture, change and secret checks. The two extra profiles
add coverage and service E2E. This setup requires 100% statement coverage in
`internal/core` and 80% in the rest of `internal` and `cmd`.
[Adjust the paths and thresholds](docs/guardrails.md#coverage-and-test-quality)
for your project. Review the plan, apply with `--yes` and run `railguard verify`.

## Share a setup

Commit the reviewed changes. Railguard records your choices in
`.railguard/project.yaml`, tracks the files it manages in `.railguard/lock.json`
and pins the engine in `.railguard/bin/railguard`. In a fresh clone, activate
the selected hooks locally.

```bash
railguard sync --plan-only
railguard sync --yes
```

Use the same commands after editing the configuration or adding a project.
Commit the updated service script when present. Preview removal with
`railguard remove --all --plan-only`.

## Documentation

- [CLI and exit codes](docs/cli.md) · [Interactive wizard](docs/tui.md) · [Installation and updates](docs/installation.md)
- [Testing, coverage and CI](docs/guardrails.md) · [Security model](docs/security.md)
- [Troubleshooting and recovery](docs/troubleshooting.md) · [Reporting issues](docs/reporting-issues.md)
- [Catalog authoring](docs/catalog-authoring.md) · [Architecture decisions](docs/decisions.md) · [Contributor instructions](AGENTS.md)

For development, use Node 24.19 or newer within 24.x, pnpm 11.21.0 and Go 1.26.
Run `pnpm install --frozen-lockfile` and `pnpm run check`. The
[website](docs/guide/) is static. Open `docs/guide/index.html` to preview it locally.
