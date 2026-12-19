# Go Error Idioms

The generic error contract (ownership per seam, boundary translation, retry, logging, tests) still governs; this file gives its Go form. Placement uses the paths of [go-layout.md](go-layout.md).

## Representation

| Observable need | Go representation |
|---|---|
| Success or failure with local diagnosis only | Textual or wrapped `error` |
| Recognize a stable category without data | Documented sentinel and `errors.Is` |
| Recover stable structured data | Small error type and `errors.As` |
| Communicate an expected business result | Outcome or result, not an `error` |
| Signal a genuinely impossible state | `panic` contained at a boundary; never for input or routine failures |

Return the `error` interface even when the implementation uses a concrete type, avoiding a non-nil interface containing a nil pointer. Reuse `context.Canceled`, `context.DeadlineExceeded`, `io.EOF`, and `fs.ErrNotExist` when they exactly express the public condition.

## Wrap and inspect

- Use `errors.Is` for categories and `errors.As` for types throughout the chain; never classify through `err.Error()`, including in tests. Avoid `==` and outer-error type assertions when wrapping is allowed by contract.
- Use `fmt.Errorf("operation: %w", err)` only when the wrapped error belongs to the observable API — `%w` creates a compatibility promise. Use `%v`, or an owned category, when exposing the cause would let callers depend on an implementation detail.
- Use `errors.Join` only for independent failures callers must inspect, such as operation and cleanup.
- Preserve `context.Canceled` and `context.DeadlineExceeded` through every layer.

## Translate Go provider errors

Secondary adapters translate `*url.Error`, `sql.ErrNoRows`, driver and SDK types, remote statuses, and bodies into the port's categories; none of them crosses into `internal/core`. The gRPC primary adapter maps to `codes.Code` and typed details; the core never returns `codes.Code`.

## Terminate

Propagate configuration errors to `main` and exit there with one actionable message; never `panic` or `log.Fatal` inside libraries. Verify decisions against the Go `errors` package docs and the protocol sources the generic contract names.
