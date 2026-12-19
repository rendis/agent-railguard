---
type: llm
weight: 1
---

The answer keeps any framework types inside `internal/adapters/primary/http` (server lifecycle in `internal/infra/server`, wiring in `cmd/<runtime>`) and partner clients in destination-named secondary adapters, with no framework or client-library types in `internal/core` or its ports.
