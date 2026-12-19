---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Can you tell me whether this Go repo is ready for the quality gates? Don't change anything, just assess. What I know:

- `go.mod` present, Go 1.24, module `example.com/shop`
- `.railguard/project.yaml` exists and selects `verification-profile:go-quality`
- `.golangci.yml` exists but CI installs `golangci-lint@latest` in the workflow
- CI runs `go test ./...` and `golangci-lint run`, not `railguard verify --changed`
- no `.gremlins.yaml`; mutation testing is not adopted
