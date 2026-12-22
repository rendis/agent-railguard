---
name: configure-go-quality
description: Assess or repair Go quality checks, tool pins, coverage scopes and service CI. Use when adopting or changing the project's verification setup.
---

# Configure Go quality

1. **Scope.** Follow the [configuration lifecycle](references/configuration-lifecycle.md). Complete when the mode (`Assess`, `Apply` or `Repair`), owner and modules are clear.
2. **Baseline.** Compare pins, native configs, CI and `.railguard/project.yaml` with [default-go-service-profile.md](references/default-go-service-profile.md). Complete when each adopted input is ready, missing or broken.
3. **Extensions.** Read [quality-profiles.md](references/quality-profiles.md) only when selecting or reviewing additional checks. For strict AI-generated or AI-modified Go assurance, consider `verification-profile:go-assurance`, `verification-profile:go-fuzz`, `verification-profile:go-mutation` and `verification-profile:go-e2e`. Apply the [decision rules](references/deterministic-gate.md) and [tool policy](references/tool-policy.md). Complete when each addition has a named risk, scope and inputs or an explicit gap.
4. **Configure.** Stay read-only in `Assess`. In write modes follow version-matched official docs. Review `railguard init --plan-only` before applying with `--yes`. For overrides use `projects.<root>.inputs`, then `railguard sync --plan-only` and `railguard sync --yes`. Complete when a second plan proposes no changes or the assessment stayed read-only.
5. **Verify.** Inspect existing evidence in `Assess`. After edits run `railguard doctor` for setup and `railguard check --format json` for the change. Share one `railguard verify` result for the same final snapshot and scope. Complete when the verdict, failures, missing prerequisites and untested behavior are reported.

## Composition contract

| Situation | Load or owner |
| --- | --- |
| Active delivery workflow | Share the result with the existing owner |
| Review of a fixed snapshot | Use `Assess` only |
| Product or test failure | Return the failure to the development or testing workflow |
