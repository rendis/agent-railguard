---
type: llm
weight: 1
---

The answer asks to remove `lettre` from `crates/core`, define a notifier port trait (named by capability, e.g. `BookingNotifier`) in core, and implement it in a new adapter crate (e.g. `crates/email` or `crates/adapter-smtp`) depending on core, wired in `crates/app`; it points out that the crate's declared dependencies are what enforces the boundary, so any new dependency in core's `Cargo.toml` is a review red flag.
