# Product decisions

Closed Railguard decisions and the observable contract derived from them. The executable
contracts are the schemas in `schemas/`, the rules in `.dependency-cruiser.cjs` and the
tests; the usage documentation describes current behavior.

## Product goal

Agent Railguard is a tool for preparing a consumer repository as a development
environment assisted by agents. From the repository it wants to configure, the user runs
an interactive CLI able to assess the project, propose or let the user pick capabilities,
and apply a reproducible configuration.

The product is not just a generic `SKILL.md` installer. Its functional scope includes
skills, relationships between capabilities, instructions for the harnesses and
verification profiles for the repository. All of them are resolved from declarative
catalog contracts and materialized through certified adapters.

## Closed decisions

### D-001 — Single source of truth

This repository contains the catalog (`railguard.yaml`), the skills, the schemas and the
CLI implementation. The product will not query or install content from other
marketplaces at runtime.

A component can declare an external runtime or service needed to fulfill its contract.
That dependency must be pinned, declared as a trust change and resolved from this
catalog; it does not turn the external provider into a source of components.

External repositories that were investigated are design references, except when a
catalog decision explicitly declares an external runtime, as in D-013.

### D-002 — Self-contained binary per platform

Railguard is distributed as a single executable per operating system and architecture
(`darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, `windows-arm64`,
`windows-x64`). The TypeScript code is bundled with esbuild and compiled with `bun build
--compile`; the binary includes the runtime, the dependencies and the project content
(`railguard.yaml` and `skills/`). Engine and content share a single version, which each
repository pins with its launcher (D-026). The consumer does not need Node.js, pnpm or
access to a registry.

### D-003 — Releases on GitHub

Every `package.json` version that reaches `main` without a release yet runs `pnpm run
check`, compiles the binaries for all platforms and publishes them together with `SHA256SUMS`
in a GitHub Release, tagging `vX.Y.Z` on the commit it built. Merging the version bump is the
whole release: no one pushes a tag, so a person or an agent that can merge does not wait on
someone who can. A push to `main` whose version is already released publishes nothing, and a
`vX.Y.Z` tag that exists without its release must name the commit being built, or the run
fails. There is no other distribution or content channel.

### D-004 — Installation with a script

```bash
curl -fsSL https://raw.githubusercontent.com/rendis/agent-railguard/main/install.sh | bash
```

The script and the releases are downloaded with `curl` or `wget`; with an authenticated `gh`,
through `gh`, which also verifies the build provenance. `install.sh` detects
the platform, downloads the binary and `SHA256SUMS` from the release, rejects any
checksum that differs and replaces `~/.local/bin/railguard` atomically. Running it again
updates to the latest release; `RAILGUARD_VERSION` pins a version. For development,
`bash install.sh --local` builds and installs from the checkout.

### D-005 — Minimum prerequisites

The installer only requires macOS, Linux, WSL or Windows with Git for Windows, Bash, an
authenticated `gh` or `curl`/`wget`, and `sha256sum` or `shasum`. On Windows, Railguard's
scripts run with the Git Bash bundled in Git for Windows, and the execute bit, which its
filesystem does not store, is recorded in the Git index.
It does not use `sudo`, does not modify shell files and warns if the installation
directory is not in `PATH`.

### D-006 — Global command and per-repository configuration

From each consumer repository, the developer-facing entry point is:

```bash
railguard
```

In an interactive terminal it opens the TUI, which starts with a read-only scan. The
entry point for agents, scripts or advanced users is subcommands such as `railguard
init` or `railguard scan --format json`. The TUI and the subcommands consume the same
functional core.

The global command is installed once per user and is used to configure repositories;
`railguard self-update` keeps it current (D-041).
The configuration, including the engine version in use, belongs to each consumer
repository (D-026).

### D-007 — Content origin

Content is resolved in this order: an explicit `--source <checkout>`, the authoring
checkout when the engine runs from it, and the content embedded in the binary. The
embedded content is materialized once per digest under
`$XDG_CACHE_HOME/railguard/content/` (by default `~/.cache/railguard/content/`).

### D-008 — Components exclusively per repository

The global installation applies only to the `railguard` application. Skills, agents, MCP
integrations, plugins, agent hooks, Git gates and any other managed configuration will
be materialized exclusively inside the consumer repository.

The product will not offer a global or personal scope for those components and will not
write to the harnesses' user directories. The scan can inspect those locations
read-only when needed to detect the harness, explain precedence or warn about
collisions with the project configuration.

If a harness only allows configuring a capability at global scope, that combination
will be declared unsupported; it will not silently degrade into a global write.

### D-009 — Minimal managed markers

When Railguard manages a section inside a file owned by the consumer, it will delimit
it with a stable identifier and no schema or version metadata:

```markdown
<!-- railguard:managed:start id="skills.mapping" -->
...
<!-- railguard:managed:end id="skills.mapping" -->
```

The `id` distinguishes the section that can be regenerated. Component identity and
version, the content hash and any migration data belong to the project's resolved
state or lock, not to the marker inserted in `AGENTS.md`, `CLAUDE.md` or another
instruction surface.

IDs are per group, not per component: `skills.mapping`, `mcps.mapping`,
`agents.mapping`, `automation.mapping` and `quality.mapping`. Each section contains the
entries of every installed component of that family. Packs do not generate a section
because they only group selections. Mappings are internal infrastructure: they do not
appear as installable components and cannot be Direct selections.

The generated content is a brief operational guide, in English, not an installation
log. Each entry states a concrete capability and the observable criterion for using,
delegating to, consulting or running the component; it adds only material limits on
network access, authorization or automatic effects. Procedures stay in the
corresponding skill or native surface and are referenced through a single canonical
pointer when one exists. Catalog details, file inventories, per-harness equivalent
paths and installation instructions are not duplicated.

### D-010 — Gentle AI is only a configuration reference

Gentle AI is used only as evidence of techniques for configuring multiple harnesses:
detection, adapters and capabilities, resolution and explanation of changes, planning,
safe writing, rollback, verification, doctor and sync.

Its TDD/RDD/SDD methodology, persona, model routing or selection, methodological
prompts and opinions on how the team should develop will not be adopted from that
product. A capability of that kind can only exist in Railguard if it belongs to this
repository's catalog and is defined by its own decision, independent of the reference
product.

### D-011 — Continuous operational feedback

The interactive interface must confirm each action immediately and, while an operation
is still active, show what it is doing. Multi-stage processes, such as `scan`, `plan`,
`apply`, `verify` or `update`, will keep a stable, ordered list of tasks with visible
states: `waiting`, `running`, `done`, `warning`, `failed` or `skipped`.

The active task will have a concrete description of the current activity. An
unlabeled spinner or a made-up percentage will not be used; a percentage will only
appear when a determinable total exists. The interface will remain responsive to
inspect detail or request cancellation, and remote checks will not freeze local
navigation.

The agent-oriented output will expose the same state changes as structured-text or
NDJSON events, without creating a second progress model.

### D-012 — Linear interactive wizard

With no subcommand and an interactive terminal, `railguard` opens a linear wizard built
with `@clack/prompts`: scan with progress and summary; main menu; components grouped by
family (or by search) with their required dependencies; harnesses; exact plan; explicit
confirmation; apply cancelable with Ctrl+C; receipt. In a managed project the menu also
offers changing the selection, removing everything and the authentication actions for
OAuth MCPs. Cancelling a prompt (Esc or Ctrl+C) goes back to the previous step.

The wizard has no logic of its own: it drives the same `InteractionSession` used by the
subcommands, so the same request produces the same plan on both paths. An invocation
without interactive stdin never opens prompts.

### D-013 — Context7 and Atlassian Rovo are the initial curated MCPs

The catalog's first `mcp-integration` is Context7. Its initial configuration is a
local `stdio` server with no login or API key:

```text
npx -y @upstash/context7-mcp@<certified-version>
```

The version will be exact in the component and in the lock; `@latest` will not be used.
The plan will show that the first startup can resolve an external package and access
the network. The absence of `CONTEXT7_API_KEY` will not be a warning, a dependency or a
blocker. A key or OAuth can be evaluated later as an optional improvement for higher
limits or private capabilities, but a secret will never be persisted in the repository.

Each adapter will render the same logical server on a project surface certified for
Codex, Claude Code, OpenCode, Cursor or VS Code. Apply will only declare `ready` when
the host can discover the package's certified tools; in the observed upstream review
these are `resolve-library-id` and `query-docs`. The integration is read-only but
open-world: its card and its plan must explain the external endpoint and that queries
must not contain secrets, personal data, proprietary code or other confidential
information.

Atlassian Rovo is the second curated integration. It uses the official remote endpoint
`https://mcp.atlassian.com/v1/mcp/authv2` and the harness's native OAuth; Railguard does
not implement OAuth, does not receive tokens and does not persist secrets. The
configuration remains strictly project-scoped. Materialization and the session are
separate cycles: installing the MCP can finish successfully even though login remains a
later action.

OpenCode and Cursor have observed real OAuth certification. Codex keeps its project
configuration, but its activation depends on the trust that Codex persists in global
configuration, and Railguard does not modify it. Claude may require organizational
approval, and VS Code keeps a guided action when consent belongs to its UI.

### D-014 — Deterministic Git gates, independent of skills

The first local gates will be native Git hooks for `pre-commit` and `pre-push`.
Railguard will materialize project wrappers and activate their root through
`core.hooksPath` in the clone's local configuration, after Review. Git never activates
hooks that come with a repository, so on each new clone the first Railguard command,
including an agent's end-of-turn hook, activates the gates the repository declares and
reports it. An existing value or executable hooks that would be left hidden are treated
as a conflict; they are never replaced.

The gates do not run skills or depend on skills being installed. They run the checks of
the selected verification profiles through `railguard check|verify`; the wrappers only
invoke those commands through the repository's launcher (D-026). The configuration,
testing and E2E skills know the contract and can propose, adapt or repair their inputs,
but their relationship is `composes` or `recommends`, not a runtime dependency.

A gate does not require a specific profile, because none serves every stack: requiring
`go-quality` would block the gate in a repository without Go. Instead, the resolver
blocks a selection that has a gate and no verification profile
(`resolution.git-gate.profile-missing`), so the hook never runs an empty check that
always passes; a language-independent profile such as `change-guard` or `secret-guard`
is enough. If it cannot materialize or demonstrate the canonical check — for example,
E2E was requested but there is no real journey and command — the plan is blocked; an
incomplete hook is not installed. The recommended mapping is a fast check on
`pre-commit` and the full profile on `pre-push`; stricter profiles can change that
explicitly.

Hooks are local feedback and can be skipped with Git mechanisms such as `--no-verify`.
Any truly mandatory policy runs in the repository's CI. The binary is a local tool, and
CI neither downloads it nor needs access to its releases: it runs `.railguard/verify.sh`,
which Railguard generates from `project.yaml` with one step per check and the thresholds
written into it. A `railguard check|verify` without `--changed` runs those same steps,
so the rules for the whole repository have a single definition; with `--changed`,
Railguard additionally judges only what the change touched.

The same contract applies to the agents' end-of-turn hook (`agent-hook:stop-check`):
Claude Code, Codex and Cursor run `railguard check --changed` when the agent tries to
finish, and the failure returns to the agent as its next instruction, with a maximum
number of retries. Only harnesses that declare the `project.agent-hooks` capability
support it; selecting it with another one blocks the plan instead of skipping it
([guardrails](guardrails.md)).

### D-015 — First-line ecosystems and harnesses

The initial ecosystems will be Go, Python, TypeScript, Java and Rust. The target harnesses
will be Codex, Claude Code, VS Code/GitHub Copilot, Cursor and OpenCode. Pi and any
other host stay out of the first line until a later decision adds them.

"Supported" does not mean every capability is available in every version. Each adapter
will publish certified versions and capabilities; a combination with no evidence can be
detected for diagnostics, but it is not configured by resemblance.

Frameworks enter as facets of a stack, under D-044: React and CSS on TypeScript first, because
monorepos with a React front and a Go or Java back are the demonstrated need. A facet adds checks
and skills to the units of its stack, runs the project's own configuration (React's ESLint rules,
Stylelint), has nothing to judge in a unit without its files, and stays independent of the
harness.

### D-016 — Modular architecture on orthogonal axes

The code will not implement a language-by-harness matrix. The core operates on facts,
resolved components, plans and artifact intents; it knows nothing about Go, Python,
TypeScript, Java or the concrete formats of each host.

Each ecosystem has a stack adapter that knows nothing about harnesses. If frameworks
are added in a later evolution, they will have independent modules that know nothing
about harnesses and do not import another stack. Each harness has an adapter that knows
only its project-scoped surfaces, precedence, capabilities and verification; it knows
nothing about languages.

Adapters only inspect or produce intents. A single engine owns all mutation, backup,
rollback and verification of the repository. TUI and CLI call the same use cases.
Dependencies between modules are enforced mechanically through import rules
(`.dependency-cruiser.cjs`) and contract tests.

### D-017 — Explicit dependencies and self-contained skills

`SKILL.md` keeps the portable contract the agent consumes: purpose, when to use the
skill and instructions. Version, source, applicability per language and non-derivable
installation relationships belong to the skill's entry in the single `railguard.yaml`,
validated by Railguard. Identity, payload, project-scoped capability, passive trust and
digests are derived from `SKILL.md`, the type and the immutable tree; they are not
repeated as manual authoring. Mandatory dependencies will not be inferred from prose or
links between folders.

The catalog's vocabulary distinguishes `includes`, `requires`, `recommends`, `composes`
and `conflicts`; a skill uses a flat list of the last four, and `includes` is reserved
for packs. Only `includes` and `requires` automatically expand the selection; every edge
must have a visible reason. The resolver validates references, types, cycles, conflicts
and capabilities before producing a plan.

Every installed skill will be self-contained: its payload and references must stay
inside its directory. A `../another-skill/SKILL.md` link is not a valid dependency;
that collaboration is declared by identity in the central catalog, and the prose only
names the skill. The exact version and the digest of the resolved closure are recorded
in the consumer's lock.

### D-018 — Pack for composition; plugin only for native extensions

The installable grouping of skills, MCP integrations, verification profiles, Git gates
and agents is called a `pack`. A pack can deliver the complete foundation without
including an agent, or include an optional agent through a separate selection.

`plugin` is reserved for a native extension packaged according to a specific harness's
contract. It will not be used as a synonym for pack, and native plugins will not be
included in the first release. If a future capability needs them, each variant will
have a central definition, permissions, lifecycle and verification of its own for that
harness.

### D-019 — Pinned development runtime

Development uses Node 24 and pnpm 11 with exact dependencies and `pnpm-lock.yaml`. The
ESM bundle only keeps external `node:` imports so Bun can compile it into a single
executable. The consumer does not run Node or pnpm.

### D-020 — Detection recommends; explicit selection decides

`applies.languages` classifies a skill as portable, matching or not yet verified
against the scan. The Recommendation Engine uses a match as an explainable reason;
being portable does not, by itself, recommend the whole catalog. No signal is an
allowlist.

A Direct selection remains valid when the language does not yet exist, when the
repository contains other languages, or when a monorepo has no matching Project unit.
Railguard shows the mismatch as non-blocking information and keeps the user's decision.
Only invalid relationships, conflicts, integrity issues or mechanical capabilities that
are genuinely not representable can block the resolution.

### D-021 — Component management is reversible

The TUI and the CLI allow removing a Direct selection from the same flow used to add it.
The Resolver recalculates the closure: a shared or still-required dependency remains and
explains its causes. The Planner compares the new resolution with the lock, and Review
shows what is removed, what is kept and which artifacts would change.

Only the mutation engine runs `remove-managed`, with the same preconditions, rollback
and verification as any apply. It never deletes recursively by name and never removes
foreign content or content outside a managed section. Registered internal content is
authoritative: if it has drift, Review fixes its observed state, and remove can withdraw
it only while that precondition still holds. The human experience starts from the
`Installed` filter; the automated one uses the same use case with `plan --remove`. There
is no second uninstall algorithm or `unmanage` in v1.

### D-022 — Acceptance uses the real product on isolated repositories

Certification exercises scan, resolve, plan, apply in a new process, status, no-op
sync, repair when applicable and remove using the compiled CLI and the same production
core. There are no writers or installation paths exclusive to tests. Tests run on
temporary repositories, never on a real checkout.

### D-023 — Assessment and recommendations evolve through independent modules

Repository Inventory walks the repository once and exposes a read-only snapshot.
Repository Assessment coordinates an open registry; each supported language lives in a
stack adapter with its own markers, fixtures and contract tests. A monorepo keeps
several Project units and is never reduced to one main language.

The Recommendation Engine consumes the catalog and the normalized facts; it does not
read files or import detectors. It returns an identity once, with all its reasons, and
installs nothing until the candidate becomes a Direct selection.

A generic detector is not adopted in v1: Linguist, enry and counting tools classify
files, not roots or workspaces; `linguist-js` also requires Node 26 against the Node 24
baseline. The traversal uses Node, and the adapters implement only structural markers. A
generic classification can be added later as weak evidence without changing the
assessment.

### D-024 — Observed state and authoritative ownership

`project.yaml` expresses intent and `lock.json` keeps resolution and ownership, but
neither proves that an artifact exists. Every run reconciles both against the
filesystem, local configuration and real probes. An artifact that is declared but
deleted becomes `missing`; content present with no demonstrated ownership becomes
foreign.

Railguard owns only registered managed units: complete files created by the app, or
envelopes inside markers. Outside a block it always preserves; inside the block the
locked state is authoritative, and a manual edit can be replaced by a repair plan or
withdrawn by remove. V1 offers no adopt, per-file exceptions or `unmanage`.

Apply finishes the whole preflight before mutating and restores from memory on failure
or cancellation; a process interruption stays visible in `git status` and is resolved
with `repair` or `git restore`. A materialization failure rolls back; a failed later
certification of the harness keeps the commit and classifies it as partial. The
executable schema is `schemas/project-state.v1.schema.json`.

### D-025 — One canonical skill and aliases per harness

When a POSIX project selects Claude Code together with a harness compatible with the
shared root, Railguard materializes each skill once in `.agents/skills/<id>` and
creates `.claude/skills/<id>` as a relative symlink to that canonical directory. The
alias is a managed unit: lock, observation, plan, apply, rollback, repair and remove all
verify both its type and its target without following escapes.

Claude Code's documentation does not describe skills linked by symlink. This was
checked on Claude Code 2.1.282 (September 2026) with `claude -p`: a skill at
`.claude/skills/<id>` as a relative symlink to `.agents/skills/<id>` appears in the
skill list and loads with the `Skill` tool with no access to `Read`, the same as a real
copy. That check should be repeated on every major Claude Code version change.

A selection exclusive to Claude Code keeps a real skill in `.claude/skills`. Windows
keeps per-harness copies because symlink availability and permissions are not a
portable contract. Native agents and instruction files do not inherit this topology:
they keep their own projection and ownership rules.

### D-026 — Each repository pins the engine version

Every configured repository contains `.railguard/bin/railguard`, a versioned launcher
that pins the version of the engine that generated it. It gets the binary from the
cache (`~/.cache/railguard/<version>/`), from a `railguard` in `PATH` of exactly that
version, or from the release, downloaded once and verified against its `SHA256SUMS`,
the same way the Claude Code installer or the Gradle Wrapper do. Hooks and instructions
call the launcher, and a global `railguard` run inside the repository delegates to it:
no one rewrites a repository with a different version by accident.

Updating is a change to the repository, not to each machine: `railguard update` makes
the target version run `sync`, which rewrites the launcher and applies its content, and
the team receives it through Git. A stderr notice, checked at most once a day in a
separate process, reports a new release; the `AGENTS.md` instructions ask the agent to
ask the user before updating. Details in
[Installation and updates](installation.md).

### D-027 — Secrets with a pinned Betterleaks and no network

`verification-profile:secret-guard` stops a change that exposes secrets. It is decided
by [Betterleaks](https://github.com/betterleaks/betterleaks) 1.8.1, the successor to
gitleaks maintained by the same authors, under the MIT license. It is an external
runtime declared under D-001: the engine pins the version and the SHA-256 of the file
and of the executable for each platform Railguard distributes, downloads it once from
the GitHub release to `~/.cache/railguard/tools/` and re-verifies the executable on
every use. If it cannot be obtained, the check stays `unavailable`, never approved.

Everything happens locally. The selection criterion was that no finding leaves the
machine, not that the network can be switched off: TruffleHog and Kingfisher were ruled
out because they validate secrets against the provider's API by default, ggshield for
being SaaS, detect-secrets and ripsecrets for lacking maintenance, and gitleaks because
it only receives security patches. Betterleaks validates only with the `--validation`
flag (`false` by default, verified in `cmd/root.go` of v1.8.1), and no configuration
file or environment variable turns it on; Railguard never passes that flag and always
passes `--redact`. It also passes `--confidence medium`: the only default rules with
`low` confidence are the generic ones, which flagged example values in tests as
passwords.

Railguard does not use Betterleaks's `git` mode: it isolates the Git configuration with
`GIT_CONFIG_GLOBAL=NUL`, which Git for Windows 2.55 rejects (upstream #352, unfixed). It
reads `git log -p --unified=0` of the branch itself, writes the lines added by each
commit at their line number under `<commit>/<path>` and scans them as files, the same
way on every platform.

The check judges the change: the commits since the base and the changed lines that do
not yet have a commit, so a secret that was committed and later deleted keeps failing
until that commit is rewritten. Exceptions (`.betterleaks.toml` or `.gitleaks.toml`,
`.betterleaksignore` or `.gitleaksignore`) are read from the base, and
`betterleaks:allow` comments are ignored: a change cannot exempt itself. A person
accepts a finding with `Railguard-Allow: secret-exposure: <reason>`, the same as in
`change-guard`. The check runs in the `check` stage, so it is run by the end-of-turn
hook of Claude Code, Codex and Cursor and by the pre-commit git gate, with no gate of
its own.

### D-028 — A guard before every agent action

Checks judge the result; the easy way out for an agent is to disable them. That is why
`agent-hook:action-guard` rejects, before it happens, whatever would dodge the
guardrails: skipping Git hooks, writing a `Railguard-Allow` trailer, changing
`core.hooksPath`, and editing with the agent's own tools `.railguard/`, `.git/`,
Codex's and Cursor's hook files, or the paths `change-guard` protects. A person makes
those changes.

Every proposal covers Claude Code, Codex and Cursor, which have a pre-action event able
to reject it (`PreToolUse` in the first two, `preToolUse` in Cursor), and each one is
validated against the real agent. The decision is deterministic and local: the managed
script has the protected paths written into it, and the engine only reads the hook's
input. It is a barrier, not a sandbox; whatever escapes through the shell is judged
afterward by `change-guard`, the git gates and review.

The same criterion gives feedback after every edit (`agent-hook:edit-feedback`): only
Railguard's own checks run, the ones that judge a single file on its own and take less
than a second (`change-integrity` and `secret-exposure` with no history), so the agent
fixes a suppression or a secret in the same edit that introduced it. The stack's checks
stay in the end-of-turn hook, which sees the complete change.

### D-029 — A removed test counts as a deleted test file

Emptying a test file leaves out of the checks the same thing that deleting it would, so
`change-integrity` also fails when a test file that still exists loses a test
declaration it had in the base. It is mechanical: every stack that recognizes
`isTestFile` has a declaration pattern (Go's `Test`, `Benchmark`, `Fuzz` and `Example`
functions, `it`/`test` with a literal name, Python's `def test…`, JUnit's
test-annotated methods, and Gherkin scenarios), and the names are compared between the
base and the change. A test that moves to another changed test file keeps its name and
does not count; renaming it does, because it cannot be told apart from deleting one and
adding another, and a person accepts it with the same
`Railguard-Allow: change-integrity` trailer. [D-034](#d-034--renamed-and-obsolete-tests-are-reported-and-each-project-sets-what-blocks)
now tells apart a rename in place and a test removed with its code, and reports both by default. The content of a test that is still
declared is out of scope: judging it is semantics, and it is measured by the stack's
coverage and mutation testing.

### D-030 — A commit is judged by what it holds

The `pre-commit` gate runs `check|verify --changed --staged`: the change is the index
compared with the base, file content comes from the index, and unstaged edits and
untracked files are left out. A commit is then blocked only by what it would record, never
by unrelated work in progress, and a problem that is staged but already fixed in the
working tree still blocks it. `pre-push`, the end-of-turn hook and CI keep judging the
whole branch, so nothing hidden outside a commit reaches the remote unjudged. Code tools
such as tests and lint still run on the working tree: isolating the index in a separate
tree would double the cost of every commit, and the push gate judges the same code with
nothing left out.

### D-031 — An agent requests, a person accepts by approving the pull request

A guard finding (`change-integrity`, `change-size`, `secret-exposure`) can be accepted only by a
person, and until now only with a `Railguard-Allow` trailer in a commit made in a terminal with
`--no-verify`. The owner wants agents to work with full control of the repository while the
decision stays a person's, with one tap in GitHub. The flow:

1. **Request.** An agent that cannot or should not fix a finding writes
   `Railguard-Request: <check-kind>: <reason>` in a commit message. The trailer has the same shape as
   the allowance, a kind and a reason, and a trailer without a reason counts for nothing. Agents may
   write it; the action guard keeps refusing `Railguard-Allow`. The request goes in an empty commit
   made *before* the change it covers (`git commit --allow-empty -m … -m 'Railguard-Request: …'`),
   because the pre-commit gate judges a commit before its message exists. A request covers the whole
   branch for its kind, not "what the branch held at that commit" as an allowance does: it states
   intent and accepts nothing, so there is no history to cut at. The failure message of every
   unrequested finding spells the command out, so an agent learns the form where it fails.
2. **Pending.** A failing check with a request for its kind ends `pending` instead of `failed`. It
   shows the reason the request gave, does not block the agent hooks, the pre-commit or the
   pre-push gate (exit code 0, verdict `pending`), and the end-of-turn hook lets the agent finish
   and tells it to open a pull request. A request for another kind does not cover a finding, and
   findings introduced after an *allowance* are still judged from that commit on, as before.
3. **Gate.** CI runs `railguard gate --pull-request <n> --base <sha>` on the pull request. It runs
   only the checks whose findings can be accepted, reads the pull request's reviews from GitHub and
   settles every pending finding: `passed` when a configured approver approved the head commit,
   `failed` otherwise. A finding with no request fails whatever the reviews say, so the person
   approves what the request names and any other finding stays red. A person's `Railguard-Allow`
   trailer keeps working in the gate.
4. **Approval.** The approvers are the `approvers` input (GitHub logins) of the profile that owns
   the check, set in `.railguard/project.yaml` (`--set 'verification-profile:change-guard.approvers=["rendis"]'`).
   An approval counts only when:
   - it is the reviewer's latest review that is not a plain comment (an approval followed by
     "changes requested" or dismissed does not count);
   - its `commit_id` is the pull request's current head commit;
   - the reviewer is one of the approvers, compared without case;
   - the reviewer is neither the author of the pull request nor a bot (`type: Bot` or a `[bot]`
     login), whatever the configuration says.

   A new commit changes the head, so the earlier approval stops counting and the report says
   which commit it was given on and asks to approve again: the person always sees the exact change.
   The check re-runs on `pull_request_review` as well as on `pull_request`, so one approval turns
   it green.

**Why these choices.**

- *Approvers are read from the base, not from the branch.* Like the Betterleaks exceptions, the
  list comes from `.railguard/project.yaml` as the target branch holds it (the `--base` revision),
  so a pull request cannot add itself or a second account as an approver. The pull request that
  first adds the list gets no approvals counted; it needs an allowance, or a second pull request.
- *A profile input instead of a new `acceptance:` section.* Every other setting of
  `project.yaml` is an input of the component it configures, so the schema of the desired state,
  the lock and the plans stay as they were. The cost is that `change-guard` and `secret-guard`
  each list their approvers.
- *The head must be checked out.* An approval applies to a commit, so the gate refuses
  (`verification.pull-request.head-mismatch`) to judge any other checkout; GitHub's default
  `refs/pull/N/merge` checkout is not the head. The workflow checks out
  `github.event.pull_request.head.sha` with full history.
- *Approvals come only from the API.* The gate reads them with the job's `GITHUB_TOKEN`
  (`pull-requests: read`) or the `gh` login; nothing in the checkout, a commit message or a
  comment can stand for one. The `pending` status exists in the engine, but a pending finding
  never counts as accepted anywhere an exit code decides: the gate is the only place that turns it
  into `passed`.

**Running the engine in CI.** Until now CI ran only `.railguard/verify.sh`, which needs no engine
and still doesn't: the whole-repository rules keep their single, engine-free definition. The gate
is a separate job because change-guard and secret-guard judge a change and read reviews, which a
shell script cannot. It gets the engine the way every hook does, from the repository's pinned
launcher (`.railguard/bin/railguard`, D-026): the pinned release, verified against its
`SHA256SUMS`, and the pinned Betterleaks verified against its digests, both cacheable in
`~/.cache/railguard`. If the engine cannot be obtained the job fails; it never passes unjudged.
The rule "consumer CI never depends on the binary" therefore applies to the whole-repository
checks, not to this optional gate.

**What it does not defend against.** Hooks are a barrier, not a sandbox (D-028), so an agent that
bypasses them can still write an allowance trailer; the gate shows every accepted trailer in its
report and the reviewer reads them, as before. A pull request can edit the workflow that runs the
gate: protect the default branch with a required status check and put `.github/workflows` under
code owners. An approval made with a person's own credentials that an agent can use is
indistinguishable from the person's.

### D-032 — Scans and units stop at nested repositories; the hooks path is read per worktree

Agents keep their git worktrees inside the checkout (`.claude/worktrees/<name>`). The repository
inventory walked into them, took their Go modules for project units of the repository and wrote
them into `.railguard/verify.sh`, which then failed in CI where the worktrees do not exist. The
inventory now skips every directory that holds its own `.git` (a linked worktree, a submodule or a
nested clone), whether or not Git ignores it. It skips every git-ignored directory, also inside
an agent configuration directory such as `.claude` or `.codex`, where ignored content is work
output (screen captures, transcripts, caches) that could exceed the inventory's byte limit. Only
the configuration Railguard reads stays inventoried when ignored: `.railguard/`, each harness
adapter's project surfaces (`.claude/skills`, `.codex/config.toml`, `.agents/skills`, …) and
`.claude/settings.local.json`. A test checks that the list covers every adapter's surfaces.

`core.hooksPath` lives in the Git configuration that all worktrees of a clone share, so a relative
value is the only one that works in all of them: each worktree runs the hooks of its own
checkout. Railguard keeps writing `.railguard/hooks`. An absolute path that points at the
`.railguard/hooks` of any worktree of the same repository is the same setting spelled
differently, so it no longer counts as drift; `status` names it and `sync` rewrites it to the
relative form. Any other value is still foreign and preserved.

### D-033 — Documentation does not count toward the size limit

`change-size` bounds what a reviewer must read as code. `**/*.md` and `docs/**` join the default
`size_excluded_paths`: prose is reviewed differently and a documentation change was blocking
deliveries that were small as code. A repository that wants them counted overrides the input.

### D-034 — Renamed and obsolete tests are reported, and each project sets what blocks

Under D-029 a test renamed in place, or one deleted together with the code it tested, failed
`change-integrity` like any deleted test. In a repository where an agent delivers most changes,
that was the most common reason to ask a person for an approval, and almost always benign;
approving out of habit weakened the check for the case it exists for. Three changes:

- **A rename in place is told apart.** Within one changed test file, a name that left every
  changed file is paired with a new name that follows the same surviving declaration (or the start
  of the file), in order, only when as many tests arrive at that place as leave it. A paired name
  is renamed; an unpaired one is still removed, so a file
  that ends with fewer tests always reports a removal, and a test that moves in from another file
  never takes the place of one that left. Comparing bodies would catch more swaps, but it needs a
  parser per language; the position is mechanical and shared by every stack. One body comparison
  is exact and needs no parser: a test of more than one line whose text reappears under a new name,
  in its own file or in another changed test file, is renamed or moved. Its text may differ only in
  whitespace and, for a move, in naming the new file's subject where it named the old one's
  (`Shell` in `Shell.test.tsx`, `Header` in `Header.test.tsx`); any other edit keeps it removed.
- **A test that went with its code is told apart.** A removed test, not paired as a rename, is
  obsolete when its text at the base mentions a symbol (function, type, class) that the change
  removed from a production file and that `git grep -w` no longer finds in any file the change
  leaves, and that no declaration the change adds repeats under another name: renaming code is
  not removing it. A deleted test file is obsolete when every test it lost is. A constant or
  variable is code as well (Go `const`, `var` and their grouped blocks, JavaScript `export
  const`), and one line with the same value under a new name is a rename. A test that reaches
  removed code through a helper of its own file is obsolete too, when the change removed the
  helper and the helper's text names that code: removing a shipped feature flag removes its key,
  the helper that set it and the test of its off state together. A helper is a declaration
  outside every test, no deeper than the tests, gone from the file, and every statement it runs
  uses the removed code (one expression counts as one statement). A broad helper that also does
  something else should have been edited: its tests stay removed and the finding names the
  statement to keep, while a narrow one is the removed code written once. One level is followed
  and the finding names the helper. What remains for a person: a broad helper written as one
  expression, and the test of a flag's on state removed with the flag, which reads like its off
  state and would pass with the flag line dropped. A test's text ends at its closing bracket, or its
  indented block in Python, so a declaration that follows it is not part of it. A symbol still mentioned
  anywhere, even in prose, keeps the test removed: the check errs toward asking a person.
  Behavior moved elsewhere under another name is new or changed code, so the stack's
  changed-line coverage and mutation testing still judge it.
- **The rules stop here.** A coherent removal is a judgment, not a mechanical fact: each new
  heuristic covers the last case seen and widens what a deleted test can hide behind. What these
  rules do not tell apart is asked of a person with `Railguard-Request`, not answered with another rule.
- **Each project decides what blocks.** The `finding_policy` input of `change-guard` sets the
  relaxable kinds (`suppression`, `test-deleted`, `test-removed`, `test-renamed`,
  `test-obsolete`) to `block` or `report`. A reported finding is listed and the check passes. The
  default reports `test-renamed` and `test-obsolete`. A protected configuration change and a file too large to scan always block:
  relaxing them would hide the policy itself, or what nobody could read. The policy is stored in
  `.railguard/project.yaml`, a protected path, so an agent that loosens it is blocked until a
  person accepts the change.

### D-035 — Test findings pass with a reason, and an approval follows its findings

Narrowing the heuristics of D-034 (renames across files, helpers, constants) kept missing the next
case: a test moved to another file with a small text change, tests removed together with the
behavior they covered, a synthetic data set over the size limit. Each one asked the owner for an
approval, and every rebase asked again. Approving out of habit protects nothing. The way a finding
is accepted changes instead of the detection:

- **A third level, `justify`.** A finding at this level fails like `block` until a commit of the
  branch carries `Railguard-Justify: <kind>: <reason>`, which an agent may write; then it passes and
  shows the reason, and `railguard report` lists every reason, so a person reads them in the pull
  request or later instead of approving each one. `<kind>` is the finding's kind, or the check
  kind to cover all of them. The four test kinds default to `justify`: a test that leaves with its
  behavior, or moves, is routine, and the reason keeps the history honest. A suppression stays
  `block`: it silences a check on code that stays, which a reason does not make safe. Protected
  configuration, a file too large to scan and secrets always need a person.
- **An approval follows the findings, not the commit.** A finding asked for with
  `Railguard-Request` passes when an approver approved the head, or an earlier commit whose findings
  for that check include all of the head's. The gate checks out the approved commit, runs the same
  check and compares findings by keys free of line numbers and commit ids (kind, path and test name;
  for a protected configuration, its content's hash; for the size, the counted files). A rebase or
  an unrelated fix keeps the approval; any new or different finding needs a new one. Secret findings
  have no such key and still need an approval of the head. What would prove this wrong: a change
  that adds risk without adding a finding key, such as growing a file that was already over the
  size limit; the size key accepts that on purpose, since the person already accepted reviewing
  those files.
- **Data files leave the size limit.** `*.jsonl`, `*.csv`, `*.tsv` and `*.parquet` are excluded by a
  separate input, `size_excluded_data`, so projects that override `size_excluded_paths` keep the
  exclusion; `["none"]` counts them again.
- **A project can turn off what a pack includes.** A selection with `disabled: true` keeps a pack's
  `includes` relation from bringing the component in, so removing a configured profile no longer
  brings it back with its defaults. A `requires` relation cannot be disabled.

### D-036 — Checks judge the change, not a mechanical or transient state

A structural refactor (moving packages, splitting layers) with Railguard on every commit exposed
checks that judged a mechanical or transient state instead of the change:

- **A move is not new code.** `change-size` counts a file Git detects as moved by the lines the move
  changed, and `change-integrity` no longer reports a test file whose tests all moved. Git's rename
  detection decides, not a Railguard heuristic. Code moved between files that Git does not pair
  still counts and is asked of a person.
- **A reason belongs to its findings.** `Railguard-Justify: <kind> <path>: <reason>` keeps a reason
  with that file's findings, and every reason a kind received is kept, so a later justification no
  longer replaces an earlier one. A commit that stages no file has nothing for the pre-commit gate
  to judge, so the empty justification commit passes while the change waits unstaged.
- **Every compiled file is checked.** `go-quality` vets again with each of `build_tags` (`e2e` by
  default), so a broken suite behind a tag fails, and reports functions no program reaches with a
  pinned `deadcode`: dead code that a migration notes and never decides now fails `verify`.
- **Debt is visible before the layout exists.** `go-architecture` says when no package matches the
  core, and `on_violation: report` lists violations as debt without failing during a migration.
- **The guards judge actions, not text.** The action guard refuses changing `core.hooksPath`, not a
  heredoc that names it, and the stop hook judges nothing while Claude Code reports a subagent in
  flight, since the subagent may hold a temporary mutation.

What would prove this wrong: a large rewrite that Git pairs as a rename and that the size limit
then lets through. The similarity threshold (50%) bounds it: a file that changed more than half is
a new file.

### D-037 — A profile chooses its Git hooks; a case header is the engine's limitation

A consumer that selected `go-mutation` for its merge-time `railguard verify --changed` also ran
mutation on every push: the push took over seven minutes instead of under half a minute.

- **A profile declares the Git hooks that run it.** A profile may declare a `git_hooks` input
  (`pre-commit`, `pre-push`, or `none`); `go-mutation` does, with both hooks by default, so nothing
  changes until a project narrows it. The managed hooks call `railguard check|verify --changed
  --git-hook <event>`, and a profile that leaves the event out is reported as `skipped` with the
  reason, never hidden. Without `--git-hook`, as CI, a merge script or a person runs it, every
  selected profile runs. The choice lives in the profile's selection in `project.yaml`, which
  `change-guard` protects, so an agent cannot quietly narrow it to get past a hook. A hook-level list of skipped
  profiles was rejected: it would put one profile's cost in another component's configuration.
- **A NOT COVERED mutant in a case header whose clause ran is an engine limitation.** Go's coverage
  profile gives a `switch` or `select` case header no block: the clause's body block starts right
  after the header's colon up to Go 1.26, and at the body's first statement from Go 1.27. Gremlins v0.6 decides coverage from that profile, so a mutant in a
  case condition reads as NOT COVERED whatever the tests do, and a change touching one could never
  pass. With `--changed`, such a mutant is no longer a failure when the `go/ast` parser places it
  in a case header and a block that starts between the header's colon and the clause's end ran in
  the package's own tests (`go test -covermode=set`), so the rule holds for either layout. The report lists it apart, with its position and the
  reason. A LIVED mutant, or a NOT COVERED one anywhere else or in a clause that never ran, still
  fails. The rule needs the Go toolchain only: the parser is a small `go/ast` helper the engine
  builds with the local `go`. The whole-repository script keeps counting every NOT COVERED
  mutant.

What would prove this wrong: a case condition whose mutant the tests would not kill although its
clause ran, such as `case a, b:` where only `a` was ever evaluated. The rule claims reachability,
not a kill, which is why the report keeps the mutant visible instead of counting it as killed.

### D-038 — Inventory and change checks handle large files independently

The old 32 MiB per-file and 512 MiB aggregate inventory limits stopped every command before
it could load a project's verification profile. Every regular file still contributes its full
SHA-256 digest. The inventory retains up to 4 MiB per file and 64 MiB in total, hashing the
rest in chunks. A later read checks the caller's byte limit first and can return uncached
content only if its size, digest and mode match the snapshot.

The change guard keeps its 16 MiB default for changed text. A project can raise
`max_scanned_bytes` or set it to `["unlimited"]` to scan the full text. The scan still needs
memory for the file and its findings. Excluding data from line counts never exempts it from
integrity checks. Git patch bodies are discarded while reading hunk headers, and index and
base blobs are read in full so the process diagnostic limit cannot hide a later finding.

A changed last byte that leaves the fingerprint unchanged, a deferred read returning new
content or a missed finding after a large hunk would invalidate this design.

### D-039 — Prove narrow Vitest edits before asking for approval

A path alone classified an explicit module extension as weakening the test runner.
The action hook and change guard now compare parsed syntax for the
[documented Vitest cases](guardrails.md#verified-vitest-edits). Other protected changes
still produce the original finding with its content digest. The parser is bundled with
the engine. Loading the project configuration to compare runtime objects would execute
untrusted code and could miss settings that depend on the environment.

A changed test selection, a reduced percentage or a different import target passing as a
verified edit would invalidate this rule. The tests exercise mixed changes and compare
the index separately from the working tree.

### D-040 — Mutate only the changed lines

`go-mutation` mutated every changed package whole and kept only the mutants on changed
lines afterwards, so its cost grew with the package, not the change: about 30 minutes for
two core packages of a service, against 11 seconds for the same 13 mutants on the changed
lines. With a comparison base and Gremlins v0.9.1 or later pinned, the check passes
`--diff <base>` and turns the project's thresholds off, which are floors for whole-package
runs. Railguard keeps judging every changed line from the report. Gremlins v0.6's `--diff`
compares repository paths with package-relative names, skips every mutant below the
repository root and still succeeds, so older versions keep the whole-package run.

A mutant on a changed line that `--diff` skips would let a survivor through, so the check
fails on any SKIPPED mutant on a changed line. The tests pin the arguments per version and
that failure.

### D-041 — The global command updates itself through its install script

Updating the global command meant running the `curl … | bash` installer again, although the
binary was already installed and already knew its release repository. `railguard self-update`
replaces it with the latest release, or `--to X.Y.Z`, also backward. The binary ships
`install.sh` and runs it with `RAILGUARD_VERSION` and the binary's own directory, so one script
downloads, verifies the SHA-256 and the build provenance, and replaces the binary for both the
first install and every update; no second download or verification path exists to drift. It
refuses to run outside an installed binary, such as a Node bundle of a checkout. Windows does not
replace a running executable, so the script renames it to `railguard.exe.old` first. It reports
the versions before and after, read back from the new binary, and changes no repository: each
keeps the version its launcher pins until `railguard update` moves it.

### D-042 — Changed-line coverage counts the suites behind a build tag

A service's adapter is often tested only by a suite behind a build tag, such as tests that need
a database. `go-assurance` measured changed-line coverage from untagged tests alone, so a change
to that adapter read as uncovered although its suite ran it, while `go-quality` already vets
those suites through `build_tags`. `go-assurance` takes its own `build_tags` (none by default, so
nothing changes until a project names one). When the untagged run leaves a changed line
uncovered, or a changed file names the tag (it builds only with it and has no untagged
statements), each tag set runs the packages whose test files name it, with the same `-coverpkg`,
and the profiles merge: a block counts as covered when any run executed it. Tagged suites run
only then, so a change they cannot help costs nothing more.

No other check runs a tagged suite, and Go writes the counters of a failing test, so a tagged
run that fails or cannot start its environment counts nothing: the outcome warns and shows its
output, and the lines only it would reach stay uncovered.
Whole-module coverage in `.railguard/verify.sh` stays untagged, since CI provides no such
environment by default.

### D-043 — A commit justifies its own findings

Git runs `pre-commit` before the commit's message exists, so a `Railguard-Justify` trailer written
in the commit that renamed or deleted a test could not satisfy the commit gate. The agent had to
unstage the change, make an empty commit with the trailer, stage the change again and commit it:
two commits, and every check of the gate ran twice. The commit gate now installs a second hook,
`commit-msg`, which Git runs after `pre-commit` with the message file, before the commit exists.
`pre-commit` reports `change-integrity` as skipped, and `commit-msg` runs only that check, on the
same staged change, with the message's `Railguard-Justify` trailers counted as the newest of the
branch. The check runs once per commit, and the pre-push gate and CI read the trailer from the
commit that carries the change, which is in their range.

- *Only a justification is read from the message.* A `Railguard-Allow` or `Railguard-Request` in
  it counts for nothing until the commit exists: an acceptance stays a person's commit, and a
  request keeps its empty commit before the change (D-031). A justification passes only findings
  whose `finding_policy` level is `justify`, as before.
- *A merge commit is left to the push.* Git also runs `commit-msg` for a merge, where the staged
  change against the old merge-base holds the other branch's work; `pre-commit` does not run for
  a merge Git makes without conflicts. The hook exits early while `MERGE_HEAD` exists, and the
  pre-push gate judges the branch against the base the merge moved to.
- *The empty commit still works.* An empty commit stages nothing, so the commit gate has nothing to
  judge, and its trailer counts for later commits as before; it remains the way to justify a
  change already committed.
- *Rejected.* Deferring `justify` findings from `pre-commit` to `commit-msg` would run the check
  twice per commit. Moving the whole gate to `commit-msg` would change which commits are judged and
  rename the `git_hooks` vocabulary profiles use. Reading the message in `pre-commit` is not
  possible: Git gives that hook none.

What would prove this wrong: a commit that records a change the hooks did not judge, such as Git
running `commit-msg` against an index other than the one `pre-commit` saw. Both hooks read the
same `GIT_INDEX_FILE`; `git commit --no-verify` skips both, as it skipped `pre-commit`.

### D-044 — Quality rules are common; each stack supplies its tools

Railguard judged quality in depth only for Go, and the rules that apply to every language
(coverage of changed lines, mutation of changed lines, an end-to-end suite that really ran) lived
inside the Go adapter. Adding Python, TypeScript, Java and Rust the same way would copy each rule
per language, and the copies would drift. Two levels replace that:

- *Common rules.* A check kind states the rule once, in the domain: changed-line coverage with a
  core threshold and another for the rest, mutants on changed lines that must die, at least one
  leaf end-to-end test that passed, the change guard and the secret scan. It knows no language.
- *Stack tools.* A stack supplies the command that measures, and reads its output into the rule's
  terms. Where tools share a format the reading is shared too: test results as JUnit XML,
  coverage as LCOV or Cobertura XML. A linter's findings are judged by its exit status; SARIF 2.1.0,
  the one formal standard for them, gets a reader when a check needs findings by line.
  Mutation has no common format (StrykerJS, PIT, cargo-mutants, mutmut and Gremlins each write
  their own), so each mutation tool keeps a reader of its own.
- *Facets.* A framework such as React adds checks to the stack it builds on and never replaces
  them.
- *Units.* Each project unit of a monorepo inherits the selected profiles' inputs and may
  override them, as Nx `targetDefaults` and moon's inherited tasks do; a change runs only the
  units it touches.
- *Pinning.* A stack's tools are pinned by the ecosystem's own mechanism and lockfile: the `tool`
  directive in `go.mod`, `devDependencies` with the package manager's lockfile, `uv.lock`, Maven
  or Gradle plugin versions, `rust-toolchain.toml` and `Cargo.lock`. Railguard runs the tool the
  project installed from its own tool directory and does not check the pin itself; a tool the
  project lacks cannot run, never passes. CI runs the same tool without the binary (the rule of
  the repository). Maven runs a plugin at the version the POM declares, and at the latest release
  when the POM declares none, so a Java project pins Spotless and JaCoCo in its POM.
  A tool with no ecosystem of its own, such as Betterleaks, stays a pinned download (D-027).

Each stack's default set is the one current adoption data and official guidance support, recorded
with its evidence when the stack is added: for example ruff and mypy for Python, Vitest and
Playwright for TypeScript, `cargo test` and cargo-llvm-cov for Rust (cargo-nextest replaces
`cargo test` through the profile's input where a project installs it), JUnit with JaCoCo for Java.
Mutation is wired where the change can be handed to the tool and its result read per line:
StrykerJS (`--mutate` line ranges), Gremlins, cargo-mutants (`--in-diff`) and PIT (the changed
classes, its XML report filtered to the changed lines, as line-level PIT is a paid plugin).
mutmut waits: it cannot be limited to a change, exits 0 with surviving mutants, and its mutant
names are no documented contract. Skills follow the same split: a generic skill states the practice (TDD, end-to-end
suites, hexagonal design, review) and keeps one reference per stack, the domain-specific
organization Anthropic's skill guidance describes.

- *Rejected.* A provider per language with its own rules (today's Go shape) multiplies the rules.
  A generic provider with no stack code cannot read mutation results or Go's coverage profile.
  Downloading every tool as a pinned binary ignores the lockfiles CI already trusts and does not
  exist for Java or Python tools.

What would prove this wrong: a stack whose tests or coverage cannot be read through JUnit, LCOV or
Cobertura without a reader of its own, or a common rule that has to ask which language it judges.
The first stack moved onto the shared readers is Go itself.

## Closed observable flow

```text
install.sh (gh | curl) → detect platform → download binary + SHA256SUMS → verify
        │
        ├── failure ──> actionable diagnostic + exit != 0
        │
        ▼
~/.local/bin/railguard (atomic replacement) <── railguard self-update runs the same install.sh
        │
        ▼
railguard init in a repository → .railguard/ with launcher, hooks and instructions
        │
        ▼
agents, hooks and global railguard → .railguard/bin/railguard → pinned-version engine
```

## Validated evidence

- [`bun build --compile`](https://bun.sh/docs/bundler/executables) generates
  self-contained executables with cross-compilation via `--target`.
- The [official Context7 implementation](https://github.com/upstash/context7/blob/master/packages/mcp/src/index.ts)
  allows `stdio` with no API key, marks its tools as read-only/open-world and documents
  that queries go out to its API.
- The [Context7 MCP `package.json`](https://github.com/upstash/context7/blob/master/packages/mcp/package.json)
  publishes the executable, the version and the Node requirement that must be certified
  and pinned before adding it to the catalog.
- The [official Git hooks documentation](https://git-scm.com/docs/githooks) defines
  `pre-commit`, `pre-push`, their exit codes and their bypassable nature; the
  [`core.hooksPath` reference](https://git-scm.com/docs/git-config#Documentation/git-config.txt-corehooksPath)
  explains how to select a hooks root per repository.
- The [Agent Skills specification](https://agentskills.io/specification) defines the
  portable structure of a skill, but not dependencies, installation or lockfiles.

## Out of scope

- global configuration of components or modifying a harness's global trust;
- native harness plugins;
- remote enforcement beyond the acceptance gate: the binary does not generate workflows, and the
  whole-repository checks in CI are `.railguard/verify.sh`, which needs no binary. Only the
  optional `railguard gate` (D-031) runs the engine in CI;
- end-of-turn hooks and MCPs of the verified harnesses on native Windows.

Global configuration of components is not open: it stays out of the product by decision
D-008.

Gentle AI's methodology, persona and model routing are not open as product scope
either: they are excluded by decision D-010.

The interactive wizard's flow is fixed by D-012.
