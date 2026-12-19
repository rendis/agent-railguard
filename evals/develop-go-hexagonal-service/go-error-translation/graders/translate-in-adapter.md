---
type: llm
weight: 1
---

Moves `sql.ErrNoRows` handling into the secondary Postgres adapter, which translates it into a sentinel declared beside the port contract (e.g. `port.ErrAccountNotFound`), so `internal/core` no longer imports `database/sql`; the service checks it with `errors.Is` instead of `==`. The adapter does not expose the driver error through `%w` (it uses the owned category, or `%v`/a private cause), because a `%w` wrap would make the driver error part of the port's API.
