---
type: llm
weight: 1
---

Plans to reproduce before changing anything with a focused run under `-race` and a high `-count` (for example `go test -race -run TestPublishDelivers -count=200 ./...`), states the expected signal before the fix (a `DATA RACE` report and/or intermittent `got []` failures) and after it (the same command clean), and presents both as expected rather than observed.
