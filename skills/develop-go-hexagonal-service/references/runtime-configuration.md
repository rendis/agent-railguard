# Go Runtime Configuration

Read this reference whenever a Go change creates, reads, maps, validates, or consumes runtime configuration. It places the configuration rules of `develop-hexagonal-service` in the Go layout and names the Go loaders.

## Place the contract

- Keep the canonical versioned defaults at `internal/infra/config/application.yaml` and the typed `Config`, loader, normalization, and validation in `internal/infra/config`.
- Make `main` select and load the configuration before constructing the graph, then pass it to `cmd/<runtime>/bootstrap.go`; each constructor receives only its cohesive typed section.
- Precedence, from strongest to weakest: variables already injected into the process environment; `application.yaml`; typed defaults declared by the configuration owner.

## Choose the loader

- `os.ReadFile` plus `go.yaml.in/yaml/v3` and explicit `os.LookupEnv` mapping (its predecessor, `gopkg.in/yaml.v3`, is archived) when the source set and precedence are small. Decode into a typed `Config`; do not pass maps through the application.
- `github.com/spf13/viper` when the requirement genuinely needs hierarchical environment mapping, several configuration sources, or Viper's precedence machinery. Configure the key mapping explicitly and unmarshal the effective result into the same typed `Config`.
- `os.Getenv` or `os.LookupEnv` directly only for values the platform already injects, centralized in the config loader.
- `github.com/joho/godotenv` only through an explicit local-development entrypoint.

When no loader exists, recommend direct `yaml/v3` plus explicit environment mapping for the three-source contract above; recommend Viper only when its added composition removes more code and policy than it introduces. Resolve any interpolation through `os.LookupEnv`.

Fail before readiness: `main` returns the loader's error with one actionable message and builds no partial graph; never `panic` or `log.Fatal` inside the config package.
