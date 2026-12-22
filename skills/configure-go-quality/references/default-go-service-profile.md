# Go Service Quality Profiles

## Baseline

Select `verification-profile:go-quality` explicitly or through the service pack. Preserve stronger adopted requirements. Inspect `.railguard/project.yaml` and the generated script to confirm scope.

- `railguard check` checks formatting, runs `go vet` and tests the change.
- `railguard verify` adds shuffled race tests and applicable dead-code checks.

Local `verify` includes whole-service and applicable change checks. Compare the Git hooks and CI with the selected checks. CI runs native service checks independently of the Railguard binary, through `.railguard/verify.sh verify` when generated. Keep cross-repository ecosystem tests local.

## Explicit assurance

For strict Go service verification, add `verification-profile:go-assurance` and `verification-profile:go-e2e` to the baseline. Point `verification-profile:go-e2e.packages` at the actual service suite, for example `./tests/e2e/...`. The foundation pack alone does not enforce coverage or E2E. Preserve existing project scopes and thresholds.

| Profile | `check` | `verify` | Inputs |
|---|---|---|---|
| `verification-profile:go-assurance` | `go mod verify` on dependency changes and lint on changes | Statement coverage across configured packages (default 100% core, 80% elsewhere), full lint and govulncheck | `tool_modfile`, `test_packages`, `core_packages`, `core_cover_packages`, `overall_cover_packages`, `core_min`, `other_min` |
| `verification-profile:go-fuzz` | — | Each configured case | `package:FuzzName:duration` cases |
| `verification-profile:go-mutation` | — | Gremlins on configured packages | `tool_modfile`, `packages` scope |
| `verification-profile:go-e2e` | — | Service tests with the `e2e` tag | Service package patterns and optional local-only `ecosystem_command` |

Use `railguard verify --changed` for targeted feedback on changed lines and affected packages. It cannot establish full coverage. A profile whose inputs keep the default `disabled` sentinel for a required scope lacks a required input. Optional inputs can stay disabled.

Strict assurance also requires repository-owned supporting inputs:

- [golangci.yml](../assets/golangci.yml) as `.golangci.yml` in each module root;
- [gremlins.yaml](../assets/gremlins.yaml) as `.gremlins.yaml` for mutation configuration;
- exact Go tool pins in the `tool_modfile`.

A repository judged by a shared policy can take the lint configuration and pins from `.railguard/repositories/` (`.golangci.yml`, `go.mod`) above it.

Pin the validated tool set atomically through repository `tool` directives:

```sh
go get -tool \
  github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.16.0 \
  golang.org/x/vuln/cmd/govulncheck@v1.11.0

# Only when mutation testing is selected
go get -tool github.com/go-gremlins/gremlins/cmd/gremlins@v0.9.1
```

Adapt inputs to the actual packages and suites. Keep fuzz runs bounded, name the E2E owner and verify the configured service. A missing behavioral proof remains a product finding.
