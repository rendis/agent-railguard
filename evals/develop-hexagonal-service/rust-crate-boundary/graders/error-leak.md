---
type: llm
weight: 1
---

Identifies `#[from] lettre::error::Error` on `core::BookingError` as leaking the SMTP library into the core, and has the adapter crate map SMTP failures explicitly (e.g. `map_err`) into a variant of the notifier port's own `thiserror` error type, with `anyhow` at most in `crates/app`.
