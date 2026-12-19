---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

I want to clean up this function without changing what it does. There are already table tests covering it in `price_test.go`, run with `go test ./...`.

```go
func Price(kind string, qty int) int {
    if kind == "basic" {
        if qty > 10 { return qty * 90 } else { return qty * 100 }
    } else if kind == "pro" {
        if qty > 10 { return qty * 180 } else { return qty * 200 }
    }
    return -1
}
```

Walk me through how you'd do it safely: what you check before touching it, the steps you take, and which commands prove the behavior did not change, in order. Don't just paste the refactored code.
