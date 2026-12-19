---
type: llm
weight: 1
---

The answer centralizes configuration in `internal/infra/config` with a typed `Config` struct and versioned defaults in `internal/infra/config/application.yaml`, loaded once in `main` before building the graph and passed as typed sections through `cmd/<runtime>/bootstrap.go`; the core pricing service receives only the threshold as a plain value, never Viper or env access.
