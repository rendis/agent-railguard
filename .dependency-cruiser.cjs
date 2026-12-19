/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    // Layers, from the inside out: shared, domain, then adapters and catalog, application,
    // interaction, then the cli and tui front ends and the src/cli.ts entrypoint. A layer imports
    // only the layers inside it.
    {
      name: "shared-imports-no-layer",
      severity: "error",
      from: { path: "^src/shared/" },
      to: { path: "^src/", pathNot: "^src/shared/" },
    },
    {
      name: "domain-imports-only-shared",
      severity: "error",
      from: { path: "^src/domain/" },
      to: { path: "^src/", pathNot: "^src/(domain|shared)/" },
    },
    {
      name: "adapters-import-only-domain-and-shared",
      severity: "error",
      from: { path: "^src/adapters/" },
      to: { path: "^src/", pathNot: "^src/(adapters|domain|shared)/" },
    },
    {
      name: "catalog-imports-only-domain-and-shared",
      severity: "error",
      from: { path: "^src/catalog/" },
      to: { path: "^src/", pathNot: "^src/(catalog|domain|shared)/" },
    },
    {
      name: "application-does-not-import-front-ends",
      severity: "error",
      from: { path: "^src/application/" },
      to: { path: "^src/", pathNot: "^src/(application|adapters|catalog|domain|shared)/" },
    },
    {
      name: "interaction-imports-only-application-and-core",
      severity: "error",
      from: { path: "^src/interaction/" },
      to: { path: "^src/", pathNot: "^src/(interaction|application|domain|shared)/" },
    },
    {
      name: "tui-renders-interaction-without-io",
      severity: "error",
      from: { path: "^src/tui/" },
      to: { path: "^src/", pathNot: "^src/(tui|interaction|application|domain|shared)/" },
    },
    {
      name: "cli-does-not-import-the-tui",
      severity: "error",
      from: { path: "^src/cli/" },
      to: { path: "^src/", pathNot: "^src/(cli|interaction|application|adapters|catalog|domain|shared)/" },
    },
    {
      name: "nothing-imports-the-entrypoint",
      severity: "error",
      from: {},
      to: { path: "^src/cli\\.ts$" },
    },
    {
      name: "stack-adapter-does-not-import-harness-or-resolution",
      severity: "error",
      from: { path: "^src/adapters/stack" },
      to: { path: "^src/(adapters/harness|domain/(recommendation|resolution))" },
    },
    {
      name: "harness-adapter-does-not-import-stack-or-assessment",
      severity: "error",
      from: { path: "^src/adapters/harness" },
      to: { path: "^src/(adapters/stack|domain/repository/assessment)" },
    },
    {
      name: "no-orphans",
      severity: "warn",
      from: { orphan: true, pathNot: "(^|/)(cli|model)\\.ts$|\\.d\\.ts$" },
      to: {},
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: {
      conditionNames: ["types", "import", "node", "default"],
      exportsFields: ["exports"],
    },
    reporterOptions: {
      text: { highlightFocused: true },
    },
  },
};
