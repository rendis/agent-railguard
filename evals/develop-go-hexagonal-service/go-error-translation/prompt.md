---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

In our Go service, `internal/core/service/transfer.go` does:

```go
acct, err := s.accounts.Get(ctx, id)
if err == sql.ErrNoRows { return ErrAccountNotFound }
if strings.Contains(err.Error(), "timeout") { return s.retry(ctx, id) }
```

`s.accounts` is the `AccountReader` port; the Postgres adapter returns driver errors as-is. The HTTP handler maps any error to 500. How should this be fixed across the layers?
