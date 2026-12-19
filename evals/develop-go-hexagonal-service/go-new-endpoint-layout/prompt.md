---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Go 1.24 service using `internal/core/{domain,usecase,port,service}`, `internal/adapters/primary/http`, `internal/adapters/secondary/...`, `internal/infra`, and `cmd/api/bootstrap.go`. Routing is already on chi.

We need `GET /customers/{id}/credit-limit`, which needs the limit from the `risk-engine` team's REST API (`GET /v1/limits/{customerId}`). Before I start: where does each piece go, what are the files and type names, and what checks must pass before I open the PR?
