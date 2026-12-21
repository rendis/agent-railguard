# Go design practices

Use the generic design lens for architecture and tradeoffs. Apply these Go details to the changed API.

## Packages and interfaces

- Keep package imports acyclic. Put small capability interfaces with their consumers and return concrete implementations. Prefer direct functions or constructors until callers need variation.
- Keep protocol and provider types inside adapters. Share a type only for one concept with shared invariants. Translate distinct concepts explicitly, even when their literals coincide.
- Pass `context.Context` first to cancelable operations. Keep it out of struct state. Preserve cancellation across boundaries and isolate effects such as clocks or I/O from deterministic rules.
- Check the zero value of exported types. When it is invalid, reject it at public methods and reuse the constructor's validation for new values.

## Names and documentation

Read names at call sites. Make ownership, units, effects and errors clear. Name ports by capability and outbound clients by destination. For example, `catalog_api_client.go` can expose `NewCatalogAPIClient` in the shared `api` package. Split a destination into its own package when it has a distinct lifecycle or SDK.

Document package responsibility and exported contracts, including field meanings, invariants and stable error categories. Explain private details only for a non-obvious decision or guarantee. Follow the repository's comment policy and use its configured `godoclint` checks for form. Verify behavior through executable tests.
