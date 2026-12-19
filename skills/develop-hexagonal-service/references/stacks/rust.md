# Rust

## Layout

Use a Cargo workspace with a virtual manifest and one crate per boundary, kept flat under `crates/` as the Cargo book suggests:

```toml
# Cargo.toml
[workspace]
members = ["crates/*"]
resolver = "3"
```

| Role | Crate |
|---|---|
| Domain, use cases, output ports (traits), application services | `crates/core` (library) |
| One adapter per technology or transport | `crates/adapter-<name>` (library, depends on `core`) |
| Infrastructure and composition root | `crates/app` (binary; thin `src/main.rs`) |

A small service may start as one crate with `domain`, `application`, and `adapters` modules, and split into crates when the boundary needs enforcing.

## Boundary enforcement

The crate graph is the check: a crate can use only the dependencies its `Cargo.toml` declares, so `crates/core` lists no framework, driver, or SDK and cannot import an adapter crate without adding it — review every dependency added to `core`. Within a crate, narrow visibility with `pub(crate)`, `pub(super)`, or `pub(in path)` so adapter internals stay private. In a single-crate layout no tool enforces module direction; record that gap or split the crates.

## Test layers

- Unit tests in each file's `#[cfg(test)] mod tests`, using in-memory port implementations.
- Integration tests in each crate's `tests/` directory; each file compiles as a separate crate against the library's public API, which is why the binary's `main.rs` stays thin and logic lives in libraries.
- One generic contract test function per port trait, called for every implementation, so an adapter swap is proved by the same assertions.

## Configuration

Deserialize into a typed `serde` struct in `crates/app`. With the `config` crate: `Config::builder()`, `add_source(File::with_name(...))`, then `add_source(Environment::with_prefix("APP"))`, `build()`, and `try_deserialize::<Settings>()`; later sources override earlier ones. Validate the struct before building adapters and return the error from `main`.

## Errors

Define typed error enums with `thiserror` in `core` and the adapters, where callers need exactly the chosen information; use `anyhow` only in the binary, where the error type does not matter. Translate provider errors inside the adapter by mapping them to the port's variant — a `#[from]` conversion from a driver error on a core enum would leak the driver into the core. `#[error(transparent)]` gives an opaque public wrapper over a private representation.

Sources: Cargo [workspaces](https://doc.rust-lang.org/cargo/reference/workspaces.html) and [package layout](https://doc.rust-lang.org/cargo/guide/project-layout.html); [Rust reference: visibility](https://doc.rust-lang.org/stable/reference/visibility-and-privacy.html); [Rust book: test organization](https://doc.rust-lang.org/book/ch11-03-test-organization.html); [config crate](https://docs.rs/config/latest/config/); [thiserror](https://github.com/dtolnay/thiserror).
