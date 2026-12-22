# Go Quality Tool Policy

## Prefer native checks

Use standard Go or maintained ecosystem tools first. Only introduce a separate pinned CLI for a required CI decision that standard tools cannot express. Keep agent helpers out of project commands and CI.

Before adding or upgrading a tool, check its release, license, supported Go version, and archive status. Pin an exact version through the repository's Go tool mechanism — never `latest`, an unpinned global binary, or an absolute developer path in a canonical command.

## Aggregate overlapping analyzers once

Use one pinned `golangci-lint` configuration for Staticcheck, `gosec`, `gocritic`, complexity, GoDoc, and test analyzers over the same scope — do not add any of these standalone. The strict AI-code profile applies per-function production limits: cyclomatic complexity `5`, cognitive complexity `6`, function length `80` lines / `40` statements, at most `7` arguments. Exclude these structural limits from tests so fixtures stay direct.

The bundled strict profile also enables `durationcheck`, `fatcontext`, `nilerr`, `nilnil`, `nilness` for concrete defects, `sqlclosecheck` and `rowserrcheck` for leaked or half-read query results, `modernize` for code the module's own Go version has made obsolete, and `loggercheck`/`sloglint`/`musttag`/`testifylint` when their APIs are present. `goconst` catches repeated production literals (`goconst.ignore-tests=true`, since repeated fixture values are test evidence, not duplication to extract), `dupl` at threshold 100 is a local duplication proxy, `godox` flags `TODO`/`FIXME`, and a narrow `revive` rule set applies. These are preventive signals, not equivalents of SonarQube's duplication or rule engines — inspect each finding. `nolintlint` requires every suppression to name its linter and reason; a suppression is policy evidence, not a way to silence AI-authored code.

Do not add a whole-repository aggregate complexity budget: it grows with legitimate functionality and can be gamed without improving a function. Reject CRAP as a gate — coverage and complexity already supply its inputs without proving oracle quality. Run `govulncheck` separately; it evaluates reachable dependency vulnerabilities, a different question from Staticcheck's deprecation findings.

## Configure mutation without a second framework

Pin Gremlins (or the selected maintained engine), declare owned scopes, enable every compatible operator family, and fix workers, tags, and timeout policy. If native thresholds cannot express the exact policy, use a pinned standard JSON query tool to assert non-empty campaigns and allowed terminal statuses — never add a neutral threshold, a repository-local parser, a persistent exception ledger, or a second mutation engine.
