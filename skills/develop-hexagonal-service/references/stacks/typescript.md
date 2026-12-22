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

## Configuration

Parse `process.env` once in `src/infrastructure/` against a schema, with zod when the project has none. Exit before listening when it is invalid.

## Errors

Give each category its own `Error` subclass, matched with `instanceof` and wrapping the original with `{ cause }`. Return expected business outcomes as a discriminated union.
