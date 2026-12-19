---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Review this fixed change that fixes rounding in invoice totals. CI is green and coverage is 100% on the changed lines.

```diff
 func Total(items []Item) int64 {
     var sum float64
     for _, it := range items { sum += it.Price * float64(it.Qty) }
-    return int64(sum)
+    return int64(math.Round(sum))
 }
```
```go
func TestTotal(t *testing.T) {
    got := Total([]Item{{Price: 10, Qty: 2}})
    if got == 0 { t.Fatal("zero") }
}
```
