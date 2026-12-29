# [![Railguard — Guide your agent. Verify the code.](docs/assets/railguard.webp)](https://rendis.github.io/agent-railguard/)

Railguard is a local CLI for projects you build with coding agents. Set your
standards once in the repository. Each new session can start with the same
instructions and skills, from defining behavior to writing a failing test.

Your agent decides how to implement the change. Railguard runs the checks you
choose with your project's own tools. It never calls a model or intercepts agent actions.

**[Get started](#get-started)** · [Explore the demo](https://rendis.github.io/agent-railguard/#workflow) · [Guía en español](https://rendis.github.io/agent-railguard/?lang=es) · [Documentation](#documentation) · [MIT](LICENSE)

## Why, if your agent already follows instructions?

An agent follows your instructions almost always. But it writes more code than you can read line by line, and an “almost” ends up in your main branch. Railguard turns what a tool can decide into a check that passes or fails.

| In your work with agents | Instructions alone | With Railguard |
| --- | --- | --- |
| **A rule you set** | The agent can forget it or bend it | A check applies it, the same every time |
| **“The tests pass”** | You take its word | The commit runs them and shows the result |
| **A shortcut, such as turning off a lint rule** | You see it in review, if you see it | Change Guard stops the commit |
| **A mistake** | You or CI find it, after the push | The agent reads the failure and fixes it, before you see it |
| **Another session, another agent** | Each one works in its own way | All get the same skills and the same checks |

> [!TIP]
> **You stop reviewing format, lint and coverage, and review what only you can decide: whether it is what you asked for.**

## From a request to a verified change

> Deduct a 10% fee when refunding an order.

What happens if the customer never paid? In this Go service, the agent uses
the testing skills to make that decision explicit before touching the code.

[![Follow the train from setup through test-first development, a blocked commit, the fix and delivery](docs/assets/workflow.svg)](https://rendis.github.io/agent-railguard/#workflow)

| Station | What happens in the Go service |
| --- | --- |
| [01 Install](https://rendis.github.io/agent-railguard/#workflow) | The Go pack installs skills, Change Guard, the secret check and Git hooks. |
| [02 Define](https://rendis.github.io/agent-railguard/#define) | Refund **45** on a paid order of **50**. Reject an unpaid order. |
| [03 Implement](https://rendis.github.io/agent-railguard/#implement) | The new test fails with **50**. The agent fixes the calculation and the test passes. |
| [04 Detect](https://rendis.github.io/agent-railguard/#detect) | **Commit blocked.** The patch also disables `errcheck` in a protected file. |
| [05 Fix](https://rendis.github.io/agent-railguard/#fix) | The agent restores the lint rule and reruns `railguard check`. Both checks pass. |
| [06 Deliver](https://rendis.github.io/agent-railguard/#deliver) | `railguard verify` checks the repo. If you use CI, it can repeat the service checks. |

The Go test checks the refund. Change Guard checks the staged files. Here’s what
the pre-commit hook catches even after the test passes.

```text
FAIL change-guard/integrity
.golangci.yml: protected path changed (protected-config)
```

[Explore the interactive tour](https://rendis.github.io/agent-railguard/#workflow) · [Watch the regression test and fix in 18 seconds](https://rendis.github.io/agent-railguard/#demo)

## Get started

### Ask your agent

Open your agent in the repository and paste this. It explains what it would add, and applies
nothing until you agree.

```text
Set up Railguard in this repository. It is a local tool that checks the code agents write: https://github.com/rendis/agent-railguard

1. Read its README. If `railguard --version` fails, show me the command that installs it and run it when I agree.
2. Run `railguard status`, and see what it recommends without applying it: `railguard init --recommended --harness <the agents my team uses> --plan-only`. `railguard catalog list` has the skills and checks you can add, and `railguard catalog show <name>` says what each one does.
3. Propose, in a few lines, the checks and skills that fit this repository and what each one is for, the files that change and the tools or dependencies not installed here. If the project already has its own command to test or lint, propose that one. Ask me what to keep.
4. When I agree, apply it with `--yes`. Then run `railguard doctor` and `railguard verify`, and tell me what passes and what does not.
5. Do not commit, and do not loosen a check to make it pass.
```

### Or do it yourself

Install it with Bash on macOS or Linux, or Git Bash on Windows, and run `railguard` in your
repository. [The wizard](docs/tui.md) detects your languages, recommends skills and checks, and
shows you the changes before applying them.

```bash
curl -fsSL https://raw.githubusercontent.com/rendis/agent-railguard/main/install.sh | bash
railguard
```

See [installation and updates](docs/installation.md) for release verification and local builds.

### Without the wizard, with options

**For the Go service in the tour**, preview the skills, verification profiles
and Git hooks from the repository root.

```bash
railguard status
railguard init --add pack:go-service-foundation --harness codex --plan-only
```

Choose one or more of `codex`, `claude-code`, `gemini`, `cursor`, `vscode` and
`opencode`. Review the plan, then replace `--plan-only` with `--yes` to apply.
For linked worktrees, review [hook isolation](docs/troubleshooting.md#git-worktrees) first.

Run `railguard doctor` to find missing prerequisites, then `railguard check` to
test your changes. The Go pack protects `.golangci.yml` and checks architecture,
quality and secrets. [Add coverage and service E2E separately](#go-service-example).

**For TypeScript, Python, Java or Rust**, Railguard recommends the quality profile of each
language it detects, so a mixed repository gets one per stack. Run `railguard` to
[choose more skills and profiles](docs/tui.md). In a monorepo, [configure each project](docs/guardrails.md#configure-a-project).

**For project recommendations**, preview `railguard init --recommended --harness codex --plan-only`.
Recommendations depend on the detected stack and installed components. Review the
plan each time. It may include verification profiles that enable Git hooks.
For guidance alone, select skills explicitly with `--add skill:NAME`.
If verification reports `verification.project.uninitialized`
or no selected profile, [select a verification profile](docs/cli.md#initialize-and-manage).

## The skills it brings

The checks say whether the result is right. The skills teach the agent how to get there: it opens the one it needs for what you ask. You install only the ones you choose.

The general ones guide Go, TypeScript, Python, Java and Rust, and there are checks for all five. Go also has four of its own.

| Skill | Language | What it does |
| --- | --- | --- |
| [`define-acceptance-criteria`](skills/define-acceptance-criteria/SKILL.md) | Any | Turns a request into cases to check, with the questions to settle first. |
| [`testing`](skills/testing/SKILL.md) | Any | Writes the test first, and tests that notice a mistake. |
| [`build-e2e-test-suite`](skills/build-e2e-test-suite/SKILL.md) | Any | Proves a whole journey against the real system. |
| [`develop-hexagonal-service`](skills/develop-hexagonal-service/SKILL.md) | Any | Changes a service without mixing its rules with the database or the framework. |
| [`develop-go-hexagonal-service`](skills/develop-go-hexagonal-service/SKILL.md) | Go | The same in Go: packages, configuration and errors. |
| [`test-go-service`](skills/test-go-service/SKILL.md) | Go | Suites, coverage and mutation in Go. |
| [`configure-go-quality`](skills/configure-go-quality/SKILL.md) | Go | Prepares the linters, the thresholds and CI. |
| [`review-go-quality`](skills/review-go-quality/SKILL.md) | Go | Reviews a change without editing it. |

## Many repositories, one setup

If you work with several repositories inside one folder, configure Railguard there once.
The folder must be a Git repository that ignores the checkouts, and it needs Git 2.54 or later.

```bash
railguard init --repositories go typescript --harness codex --plan-only
```

Applied with `--yes`, each commit and push in those repositories runs the checks for the
languages it has, and looks for secrets. Nothing is written to their files. Commit the
configuration to start: until then their commits are blocked. After cloning another
repository, run `railguard connect`. A push checks the outgoing change, so failures that a
repository already had elsewhere do not stop it.

A repository with its own Railguard keeps its own rules, and you can change a value, such as
coverage, for just one. See [how a shared policy works](docs/guardrails.md#share-one-policy-across-repositories).

## What it can check

Choose what fits each project. No model decides a result: your project's own tools do, or a
fixed rule.

| Check | What it stops | Stacks |
| --- | --- | --- |
| Quality | Format, lint, type and test failures | Go, TypeScript, Python, Java, Rust |
| Assurance | Changed lines without coverage and dependencies with known vulnerabilities | Go, TypeScript, Python, Java, Rust |
| Mutation | Changed lines that can break without a test noticing | Go, TypeScript, Java, Rust |
| End to end | A service suite that fails or runs no test | Go, TypeScript, Python, Java, Rust |
| Architecture | Imports that cross a layer | Go, or your project's own boundary tests |
| Change Guard | Edits to protected files. It also warns of deleted tests and large changes | Any |
| Secret Guard | A key or token in a commit. It scans on your machine and sends nothing | Any |

TypeScript also has dead code and CSS checks, and Go has fuzzing. See
[the native checks by stack](docs/guardrails.md#native-checks-by-stack) and
[how to accept a false alarm](docs/guardrails.md#change-and-secret-checks).

## When checks run

| When | What runs |
| --- | --- |
| While editing | `railguard check` runs fast checks on changes. |
| Before delivery | `railguard verify` adds whole-repository checks and any configured local ecosystem tests. |
| With hooks enabled | Pre-commit checks staged changes. Pre-push verifies a clean HEAD: the whole repository, or only the outgoing change below a shared folder. |
| In CI (optional) | The generated `.railguard/verify.sh verify` repeats the service checks without downloading Railguard. |

A ready setup means the inputs are in place. Run the checks to see what passes.
Your team still decides whether the tests cover the right behavior.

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
