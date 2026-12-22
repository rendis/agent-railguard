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

Unit tests use in-memory port implementations. Adapter tests live in each crate's `tests/`. Share one generic contract test function per port trait.

## Configuration

Deserialize a typed `serde` struct in `crates/app`, with the environment source added after the file. Validate it before building adapters and return the error from `main`.

## Errors

Use `thiserror` enums in `core` and the adapters, and `anyhow` only in the binary. Map provider errors to the port's variant explicitly: a `#[from]` conversion from a driver error on a core enum leaks the driver into the core.
