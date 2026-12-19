---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

I'm writing a test for our shipping fee calculator. Here's my draft, can you improve it before I commit?

```go
func TestFee(t *testing.T) {
    for _, w := range []float64{1, 5, 20} {
        got := Fee(w)
        want := baseRate + w*perKg   // same formula the code uses
        if got != want { t.Errorf("Fee(%v)=%v want %v", w, got, want) }
    }
}
```

The spec says: up to 2 kg flat 5.00, above 2 kg 5.00 plus 1.50 per extra kg, max 30.00.
