---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Our Go quality setup needs repair. The CI job currently is:

```yaml
- run: go install github.com/golangci/golangci-lint/cmd/golangci-lint@latest
- run: golangci-lint run ./...
- run: go test ./...
```

We use the baseline go-quality profile. Walk me through the repair so local and CI behave the same: which mode you work in, what you change and through which commands, and how you prove the result, in order. Don't touch product code or tests.
