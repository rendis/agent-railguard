---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Repair our Go quality setup. The CI job currently is:

```yaml
- run: go install github.com/golangci/golangci-lint/cmd/golangci-lint@latest
- run: golangci-lint run ./...
- run: go test ./...
```
We use the baseline go-quality profile. Fix the config so local and CI behave the same. Don't touch product code or tests.
