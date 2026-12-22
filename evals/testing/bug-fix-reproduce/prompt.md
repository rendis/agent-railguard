---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Users report that a refund of exactly the remaining balance is rejected with `ErrExceedsBalance`. Here is the code:

```go
func (a *Account) Refund(amount int64) error {
    if amount >= a.Remaining {
        return ErrExceedsBalance
    }
    a.Remaining -= amount
    return nil
}
```

The test file is `account_test.go` and runs with `go test ./...`. Walk me through how you'd fix this test-first: which test you write first, the exact command and the failure you expect from it, what you change, and which commands prove the fix, in order. Don't just hand me the corrected code.
