---
type: llm
weight: 1
---

The answer identifies `#[from] lettre::error::Error` on the core error enum as leaking the SMTP library into the core, and proposes mapping SMTP failures to a port-level variant inside the adapter (e.g. with `thiserror` enums), keeping `anyhow` at most in the binary.
