---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Rust workspace: `crates/core` (domain + use cases), `crates/http` (axum handlers), `crates/app` (main). I need to add sending a confirmation email when a booking is created. A contributor opened a PR that adds `lettre` to `crates/core/Cargo.toml` and calls SMTP from `create_booking`, plus `#[from] lettre::error::Error` on `core::BookingError`.

What should I ask for in review, and what's the right shape?
