---
type: llm
weight: 1
---

Before any production change, names a test in `account_test.go` that refunds exactly the remaining balance and expects success (no error, remaining becomes 0), gives the narrowest command that runs it (for example `go test -run <TestName> ./...`), and states the expected RED failure: `ErrExceedsBalance` returned, matching the reported defect rather than a compile or setup error. Only after that does it plan changing `>=` to `>`.
