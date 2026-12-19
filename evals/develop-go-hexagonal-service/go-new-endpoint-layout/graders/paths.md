---
type: llm
weight: 1
---

The answer places the read use case (a Query) in `internal/core/usecase`, a capability-named port (e.g. `CreditLimitReader`) in `internal/core/port`, orchestration in `internal/core/service`, the handler and DTO in `internal/adapters/primary/http`, the REST client in `internal/adapters/secondary/api` named after the remote system (e.g. `risk_engine_client.go`, `RiskEngineClient`, `NewRiskEngineClient`) rather than a generic `Client`, and wiring in `cmd/api/bootstrap.go`.
