# Runtime Configuration

Read this reference whenever a change creates, reads, maps, validates, or consumes runtime configuration. The stack reference names the loader idiom.

## Own the runtime contract

- Keep the canonical versioned defaults, the typed model, the loader, normalization, and validation in one infrastructure configuration owner.
- Make the entry point load the configuration before constructing the graph, then pass it to the composition root; each constructor receives only its cohesive typed section, never a raw map or the whole environment.
- Keep file formats, environment names, endpoints, credentials, pools, and technical timeouts outside the core. Pass only technology-agnostic policies into the core when the application genuinely owns them.
- Treat other data files, such as capability catalogs, permissions, fixtures, and manifests, as adapter-owned static data, not global runtime configuration.

## Resolve sources deterministically

Declare one precedence, from strongest to weakest: values injected into the process environment; the versioned configuration file; typed defaults declared by the configuration owner. Read environment variables only in the configuration owner, never throughout adapters. A local `.env` file loads only through an explicit development entry point; production consumes its process environment.

Inspect the repository's current loader and pinned versions first, and preserve an established coherent mechanism. When none exists, choose the narrowest loader that implements this precedence; a multi-source framework earns its place only when it removes more code and policy than it introduces.

An expression such as `${TOKEN}` inside a configuration file is inert text unless the loader implements interpolation. Add interpolation only for an observed requirement, reject missing required variables, and test escaping and empty-value semantics — never apply unrestricted expansion to arbitrary files.

## Start only from valid configuration

1. Establish typed defaults.
2. Read the selected configuration file; let deployment supply an explicit path instead of deriving one from source files or developer directories.
3. Apply environment overrides.
4. Parse and normalize durations, URLs, sizes, enums, and other semantic types.
5. Validate required values, ranges, cross-field rules, and mutually exclusive choices.
6. Return either one complete immutable configuration or an actionable startup error with no partial graph.

Fail before readiness when required configuration is absent or invalid. Never log secrets, tokens, connection strings, private keys, or a complete sensitive configuration; keep secrets in injected environment variables or a secret manager, and use non-secret placeholders or empty values in versioned files.

Test default-only, file, environment override, malformed input, missing required values, sensitive diagnostics, and every explicit interpolation branch. A production-like startup test must prove that configuration is loaded and validated before server or adapter construction.
