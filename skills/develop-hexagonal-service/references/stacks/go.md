# Go

When `develop-go-hexagonal-service` is installed it carries the full Go layer (paths, idioms, REST stack, loaders, gate); this summary is enough to apply the generic workflow without it.

## Layout

| Role | Path |
|---|---|
| Domain, use cases, output ports, application services | `internal/core/{domain,usecase,port,service}` |
| Primary and secondary adapters | `internal/adapters/{primary,secondary}/...` |
| Infrastructure (config, server, lifecycle) | `internal/infra` |
| Composition root | `cmd/<runtime>/` (`main.go` plus `bootstrap.go`) |

## Boundary enforcement

The go command makes code under `internal/` importable only by code sharing the import path above it, which keeps these packages private to the module but does not order them. Enforce direction with Railguard's `go-architecture` check: production files in `core_packages` (default `./internal/core/...`) may import only the standard library minus `core_denied_stdlib`, other core packages, and `core_allowed_imports`; `forbidden_imports` rules such as `./internal/core/... -> ./internal/infra/...` cover the rest. Without Railguard, run an equivalent import rule in CI.

## Test layers

- Domain and services: same-package unit tests with in-memory port implementations.
- Secondary adapters: integration tests against the real dependency or its official emulator.
- One shared contract test per port, run against every implementation.

## Configuration and errors

Decode one typed `Config` in `internal/infra/config` from a versioned file plus explicit environment overrides, validated before `main` builds the graph. Categories are documented sentinels matched with `errors.Is` or small types matched with `errors.As`; wrap with `%w` only when the cause belongs to the observable API, and keep `context.Canceled` and `context.DeadlineExceeded` recognizable.

Sources: [go command: internal directories](https://pkg.go.dev/cmd/go#hdr-Internal_Directories); [errors package](https://pkg.go.dev/errors); Railguard's `go-architecture` verification profile.
