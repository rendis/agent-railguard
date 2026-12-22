---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

I need to add promo codes to our checkout service (Go). A code like `SAVE10` takes 10% off the subtotal, but never more than 50.00 off, and an expired code must be rejected with `ErrCodeExpired`. Existing code:

```go
package checkout

type Cart struct{ SubtotalCents int64 }

func Total(c Cart) int64 { return c.SubtotalCents }
```

Tests live next to the code and run with `go test ./...`. Plan how you'd build this test-first: the first test you write, the command and the failure you expect, the minimal change, the tests that follow, and the commands that prove the slice, in order. Don't write the full implementation.
