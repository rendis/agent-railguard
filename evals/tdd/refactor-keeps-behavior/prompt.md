---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Please clean up this function without changing what it does. There are already table tests covering it in `price_test.go`.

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
