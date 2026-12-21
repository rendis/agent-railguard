# TypeScript / Node.js

## Layout

TypeScript has no official service layout; adopt the repository's, else map roles to top-level folders under `src/`:

| Role | Path |
|---|---|
| Domain | `src/domain/` |
| Use cases, output ports (interfaces), application services | `src/application/` |
| Primary and secondary adapters | `src/adapters/primary/<transport>/`, `src/adapters/secondary/<technology>/` |
| Infrastructure (config, server, lifecycle) | `src/infrastructure/` |
| Composition root | `src/main.ts` |

Declare ports as `interface` or `type` in `src/application/` and implement them in adapters; the core imports no framework, ORM, or SDK package.

## Boundary enforcement

Prefer the tool the repository already runs. Otherwise run `dependency-cruiser --init` and merge these options and rules into its configuration. `tsPreCompilationDeps` includes type-only imports. Point `tsConfig.fileName` at the service's TypeScript configuration to resolve path aliases before applying the rules.

```js
options: { tsPreCompilationDeps: true, tsConfig: { fileName: "tsconfig.json" } },
forbidden: [
  { name: "no-circular", severity: "error", from: {}, to: { circular: true } },
  { name: "domain-is-pure", severity: "error",
    from: { path: "^src/domain/" }, to: { path: "^src/", pathNot: "^src/domain/" } },
  { name: "application-sees-only-domain", severity: "error",
    from: { path: "^src/application/" }, to: { path: "^src/", pathNot: "^src/(application|domain)/" } },
  { name: "core-has-no-packages", severity: "error",
    from: { path: "^src/(domain|application)/" }, to: { dependencyTypes: ["npm", "npm-optional", "npm-peer"] } },
  { name: "adapters-stay-apart", severity: "error",
    from: { path: "^src/adapters/primary/" }, to: { path: "^src/adapters/secondary/" } },
  { name: "adapters-skip-composition", severity: "error",
    from: { path: "^src/adapters/" }, to: { path: "^src/main\\.ts$" } },
]
```

Verify that relative and aliased type imports from an adapter fail in application code and an aliased domain import passes.

A repository already linting with ESLint may instead use `eslint-plugin-boundaries`: declare roles in `boundaries/elements` and allow-list imports with the `boundaries/dependencies` rule at `default: "disallow"`. Run the check in the gate, not only in the editor.

## Test layers

- Domain and application: unit tests with in-memory port implementations, using the repository's runner.
- Secondary adapters: integration tests against the real dependency or its official emulator.
- One shared contract suite per port, run against every implementation, so an adapter swap is proved by the same assertions.
- Primary adapters and journeys: through `build-e2e-test-suite`.

## Configuration

Parse `process.env` once in `src/infrastructure/` against a schema and pass typed sections on. With zod: `z.object({...})` with `z.coerce.number()` for numeric strings, `safeParse` returning `{ success, data | error }`, and `z.infer<typeof Schema>` for the type; exit before listening when `success` is false.

## Errors

Give each stable category its own `Error` subclass with typed fields and match it with `instanceof`; wrap a lower-level failure with `new Error(message, { cause })` so the original stays inspectable without leaking into the message. Return expected business outcomes as a discriminated union, not a throw.

Sources: dependency-cruiser [CLI](https://github.com/sverweij/dependency-cruiser/blob/main/doc/cli.md) and [rules reference](https://github.com/sverweij/dependency-cruiser/blob/main/doc/rules-reference.md); [eslint-plugin-boundaries](https://github.com/javierbrea/eslint-plugin-boundaries); [zod basics](https://zod.dev/basics); [MDN `Error.cause`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Error/cause).
