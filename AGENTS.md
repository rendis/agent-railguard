# Agent Railguard

Railguard (`railguard`) configures a Git repository so coding agents work with specialized skills and inside deterministic quality guardrails. This repository holds the engine, the catalog it ships and the contracts that make it reproducible. The [acceptance contract](docs/decisions.md#acceptance-contract) defines what each release guarantees.

## This repository

- `src/`: TypeScript engine in layers, from the inside out: `shared`, `domain`, `adapters` and `catalog`, `application`, `interaction`, then the `cli` and `tui` front ends; `.dependency-cruiser.cjs` lets each layer import only the layers inside it.
- `railguard.yaml` and `skills/`: the catalog and skill payloads, embedded in the binary. `railguard --source <checkout>` tries them without rebuilding.
- `evals/`: at least three `claude plugin eval` cases per catalog skill (`evals/<skill>/<case>/`), shape-checked by `pnpm run check`; running them costs model calls. `.claude-plugin/plugin.json` lets the runner load the skills and compare against a run without them (`claude plugin eval . --eval-dir evals/<skill> --judge-model sonnet --no-publish --max-cost-usd <usd>`).
- `schemas/`: the public contracts (catalog, project state, plan, result).
- `tests/`: behavior tests on temporary repositories, never on a real checkout.
- `docs/`: user documentation, [decisions](docs/decisions.md) and the static GitHub Pages site (`docs/guide/`). Open `docs/guide/index.html` to preview the site locally.
- Everything in the repository is in English: code, CLI output, identifiers, documentation and commits. The website also carries a Spanish translation.

Before delivering, run `pnpm run check` (typecheck, tests with coverage thresholds, eval structure, import boundaries, bundle smoke test). It needs Node 24, pnpm 11 and Go 1.26. `bash install.sh --local` builds and installs the binary of this machine with Bun. A release is the `package.json` version reaching `main`: the `Release` workflow tags it `vX.Y.Z` and publishes it.

## Rules

- The project is public: no company, client, project or person data in code, docs, tests, fixtures or commits.
- Railguard is a local tool. Consumer CI runs its own commands and must never depend on the binary or on access to its releases for the whole-repository checks (`.railguard/verify.sh`).
- Agents must report failed or blocked checks and must never bypass Git hooks or loosen policy to make a change pass.
- Conventional Commits, without AI attribution.
- Replace obsolete paths atomically and remove the displaced code. Add compatibility or migrations only for an observed external contract the task requires.
- Prefer maintained standard capabilities; keep custom code narrow and owned by the component that needs it.
- Keep project guidance in AGENTS.md and versioned skills. Keep verification independent of agent providers.

## Deterministic core

Keep each promised check deterministic. Define its scope, reproducible inputs, actionable diagnostics and non-zero failure result. Delegate to native tools first. Add custom logic only for a demonstrated gap in a guarantee or a measurable simplification. Before adding a check, ask whether it would still be useful in six months without rework. If it depends on how today's agents misbehave or has to follow many forms of the same problem, leave it to instructions, skills and review. Keep generated reports, caches and temporary installations out of versioned source.

## Review and closure

- Start every review with the [acceptance contract](docs/decisions.md#acceptance-contract), the user's requirements and the exact revision or working tree under review. Keep that scope fixed.
- [Classify findings](docs/decisions.md#classifying-findings) as **defect**, **improvement**, **extension** or **out of scope**. Only a reproducible defect blocks acceptance. Cite the violated guarantee, minimal reproduction, expected result and observed result. Report unconfirmed observations as such.
- For a defect, reproduce it in a regression test before fixing it. Keep the valid counterpart passing. When a guarantee changes, update its linked tests and the contract together.
- Close when the agreed checks pass and no defect remains in scope. A review with no findings is a valid result. Report any required check that could not run as unverified. Reopen for new evidence of a violation or an explicitly agreed change in scope.

## Change workflow

1. **Discover.** Read the smallest relevant code, tests, docs and consumers; state the evidence that the change is needed.
2. **Contract.** Define the behavior, success criteria and deterministic checks. Ask only when a decision changes public behavior, persistence, security, cost or external systems.
3. **Implement.** Build the smallest end-to-end slice and preserve unrelated work.
4. **Verify.** Run the narrowest discriminating check first, then `pnpm run check`.
5. **Challenge.** Review the exact diff against the contract. Check permissions, portability, false positives and false passes. Recheck affected guarantees after a fix.
6. **Deliver.** Report changed contracts, observed checks and remaining decisions. Publishing, installing into other repositories or changing remote systems requires explicit user authority.

## Skills

Keep `SKILL.md` concise and procedural, with branch-specific detail behind direct pointers to `references/`. A practice that applies to every language lives in a generic skill with one reference per stack; a language skill holds only that language's specifics and `requires` the generic one. A new or changed skill comes with eval cases that test what it adds over a run without it. Implement repeated or fragile operations as tested scripts inside the skill, and keep each skill self-contained: its dependencies are declared in `railguard.yaml`, never through links to other skills.
