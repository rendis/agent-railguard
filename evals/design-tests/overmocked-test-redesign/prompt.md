---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

This test passes but a teammate swapped two arguments in production and nothing failed. Why, and how should it be redesigned?

```go
func TestTransfer(t *testing.T) {
    repo := new(MockRepo)
    repo.On("Debit", mock.Anything, mock.Anything).Return(nil)
    repo.On("Credit", mock.Anything, mock.Anything).Return(nil)
    svc := NewService(repo)
    err := svc.Transfer("a", "b", 100)
    assert.NoError(t, err)
    repo.AssertCalled(t, "Debit", mock.Anything, mock.Anything)
}
```
