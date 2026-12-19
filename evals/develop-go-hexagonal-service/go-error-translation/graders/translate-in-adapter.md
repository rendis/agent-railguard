---
type: llm
weight: 1
---

The answer moves `sql.ErrNoRows` handling into the secondary Postgres adapter, which translates it into a port-owned sentinel (e.g. `port.ErrAccountNotFound`) so `internal/core` no longer imports `database/sql`, and the service checks it with `errors.Is` instead of `==`.
