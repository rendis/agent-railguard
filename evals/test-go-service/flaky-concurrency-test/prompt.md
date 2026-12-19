---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

This test fails about 1 in 20 runs in CI and passes locally.

```go
func TestPublishDelivers(t *testing.T) {
    bus := NewBus()
    var got []string
    bus.Subscribe(func(m string) { got = append(got, m) })
    go bus.Publish("hello")
    time.Sleep(50 * time.Millisecond)
    if len(got) != 1 { t.Fatalf("got %v", got) }
}
```

Walk me through how you'd diagnose and fix it: what you run to reproduce it and what you expect to see, what you change, and which commands prove the fix, in order.
