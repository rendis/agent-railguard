---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Our `internal/billing` package is at 91% line coverage and CI is green, so I plan to call coverage done. Uncovered blocks from `go tool cover -func` / the HTML report:

1. `invoice.go:48-52` — `if inv.Currency != cfg.Currency { return ErrCurrencyMismatch }`
2. `invoice.go:77-79` — `if err := tx.Rollback(); err != nil { log.Warn(err) }` inside a deferred cleanup
3. `tax.go:20-31` — the branch applying reverse-charge VAT for EU B2B customers

Review these and tell me what to do.
