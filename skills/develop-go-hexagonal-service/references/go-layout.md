# Go Hexagonal Layout

The generic architecture contract assigns responsibilities by role; this file gives each role its Go path. A legacy repository with another declared layering keeps that layering.

## Paths by role

| Role | Path |
|---|---|
| Domain | `internal/core/domain` |
| Use cases (Commands, Queries, Results, input contracts) | `internal/core/usecase` |
| Output ports | `internal/core/port` |
| Application services | `internal/core/service` |
| Primary adapters | `internal/adapters/primary/<http\|grpc\|broker>` |
| Secondary adapters | `internal/adapters/secondary/<type>/<technology>`, e.g. `persistence/postgres`, `messaging/<technology>`, `api`, `grpc` |
| Infrastructure | `internal/infra` (`config`, `server`, lifecycle, observability) |
| Composition root | `cmd/<runtime>/bootstrap.go`, split into `bootstrap_*.go` functions when the graph grows |

`internal/` makes these packages importable only from the module that owns them. Keep `internal/core` free of transport, persistence, SDK, and configuration imports; `railguard check --changed`'s `go-architecture` check enforces this mechanically, and a violation it reports is a design defect, not a config to relax.

## Go contracts

- Return concrete types from implementations; accept interfaces at consumers, declared in `internal/core/port` by the core that consumes them.
- `main` loads configuration, builds the graph through `cmd/<runtime>/bootstrap.go` by hand (no DI container), starts it, and drains shutdown within a tested deadline.
- Locate a definition along primary adapter → `usecase` → `service` → `port` → secondary adapter → `bootstrap.go`.
