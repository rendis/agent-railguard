# Catalog authoring

Edit [railguard.yaml](../railguard.yaml) to change the components Railguard ships.
For one project's commands or thresholds, use
[project settings](guardrails.md#configure-a-project) instead.

Try a local catalog and its skills against a disposable Git project before rebuilding.

```bash
railguard --source /path/to/checkout catalog list --format json
railguard --source /path/to/checkout status --cwd /path/to/project --format json
```

## Component description

Give each entry a one-line `description` for lists and a required `details` field
explaining when to use it, what it does and what it needs. For a skill, put the
description in `SKILL.md` front matter and details in the catalog.

## Identity and relations

Give each component a local ID and an exact semantic version. Reference it by
`kind:id` using `skill`, `verification-profile`, `git-gate` or `pack`. Use `requires`
for a dependency and `includes` to compose a pack. A skill can suggest a profile
with `recommends`. Include that profile explicitly in any pack that should enable
its checks and default Git hooks.

```yaml
relations:
  - kind: requires
    target: skill:testing
    reason: The behavior requires a test-first cycle.
```

The resolver selects shared dependencies once and records why each was selected.
Cycles, missing targets, duplicates and unknown fields invalidate the catalog.
See the [catalog schema](../schemas/railguard.v1.schema.json).

## Skills

- Point `source` at a self-contained directory under `skills/`. Keep scripts and
  assets there. The release embeds the catalog and skill files with their modes.
  Symlinks are rejected.
- Match the front matter `name` to the directory. In at most 320 characters,
  describe the capability and when to use it. Keep the procedure in the body.
- Link every Markdown file under `references/` directly from `SKILL.md` and
  state when to read it. Declare dependencies through catalog relations.
- Omit `applies.languages` for portable skills. Use `go`, `python`, `typescript`,
  `java` or `rust` to guide recommendations. Users can still select a skill
  before the corresponding project exists.
- Add cases under `evals/<skill>/<case>/` that distinguish the skill's contribution
  from an unaided run. Each skill needs at least three cases.

## Quality and Git gates

Set `recommended: true` on the one profile a project in its languages should start
with. Without languages, it recommends the profile only for a folder that configures the
repositories below it. The other profiles stay opt-in.

For each check, declare an `id`, provider `kind`, `stage` and any `params`.
Put fast checks in `check` and additional delivery checks in `verify`. A stack
profile runs for matching project roots. Changed mode selects affected projects.
A command can still test an entire package.

| Kind | How the check decides |
| --- | --- |
| `command` | Exit 0 passes, 127 means unavailable and other ordinary nonzero exits fail. |
| `command-coverage` | Read LCOV, Cobertura or JaCoCo and apply coverage thresholds. |
| `command-e2e` | Read a JUnit XML file or directory and require at least one passing test. |
| `command-mutation` | Judge changed lines using mutation-testing-elements JSON or PIT XML (`params.format: pit`). Omit `params.report` only if the tool limits itself to the change and decides by exit status. |

Use an existing kind when the command or report can express the rule. For a new
decision, implement a `CheckProvider` and test its supported kinds.

### Command parameters

- `params.input` names the profile input holding the command. Commands run from
  the project root. `params.tool_dir` adds tool directories such as
  `node_modules/.bin` from there up to the Git root, nearest first.
- `params.project_tools` lists the tools that count only when they are in `tool_dir`,
  separated by spaces. One installed on the machine is not used.
- `params.requires` probes a tool such as `cargo mutants --version`.
- `params.when` runs a check on a change only if a changed path matches the expression.
  `params.prelude` runs shell code in the same shell before the command.
  Built-ins `{java-build}` and `{cargo-package}` resolve the Java build and
  Cargo package. Use `skip <reason>` when a root has no work of its own.
- `params.report` names the report relative to the project. Use `{reports}`
  in both command and path for a fresh directory.
- `params.exclusive: true` runs a check alone after parallel change checks.
  Use it for shared build directories or timing-sensitive mutation tests.
- Set `params.includes_test` to `<profile>/<test>` only when the default coverage
  command runs that entire suite. The planner keeps separate tests for custom
  commands and when coverage has no eligible sources.
- To split a default service suite from a broad test or coverage command, pair
  `params.separate_suite` (for example, `python-e2e/e2e`) with `params.exclude_args`.
  The planner appends the arguments only when both checks use their defaults
  in the same project. Verify execution counts with the native runner.

### Change inputs

Changed commands receive `RAILGUARD_CHANGED=1`. The generated whole-repository
script runs all configured roots. Use these substitutions in the catalog.

| Expression | Expansion |
| --- | --- |
| `{changed_ranges}` | Changed source lines as `path:start-end` ranges. |
| `{changed_diff}` | A unified diff file with paths relative to the project or the root located by `params.diff_root`. |
| `{changed_classes}` | JVM class globs for changed sources under `params.source_root`. |
| `{nearest:WRAPPER\|TOOL}` | Nearest executable wrapper up to the Git root, or the installed tool when absent. |

### Git hooks

A gate requires a verification profile. Profiles enable `git-gate:pre-commit-check`
and `git-gate:pre-push-verify` by default. For the repositories below a folder, the push
gate is `git-gate:pre-push-verify-changed`. Users can disable a default or select
another gate for that event. Leave default gates out of a pack's `includes` so
the user retains that choice. Review the plan for changes to `core.hooksPath`
and `.railguard/hooks/`.

## Project instructions

The engine writes one managed workflow block in `AGENTS.md`. Keep project standards
outside that block, procedures in skills and repeatable checks in profiles.

## Validation

```bash
pnpm exec vitest run tests/catalog tests/resolution tests/project
pnpm run check
```

The full check includes evaluation structure checks.
Running the model evaluations separately incurs model usage. Add an adapter and
an independent contract test for each new stack or harness.
