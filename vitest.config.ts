import { defineConfig } from "vitest/config";

export default defineConfig({
  // Matches the esbuild text loader: Markdown the CLI prints, Go helpers and the install script it runs are imported as strings.
  plugins: [{
    name: "text-modules",
    transform(code, id) {
      return id.endsWith(".md") || id.endsWith(".go") || id.endsWith(".sh") ? `export default ${JSON.stringify(code)};` : undefined;
    },
  }],
  test: {
    environment: "node",
    tags: [{ name: "portable", description: "Run on macOS and Windows in addition to the complete Linux suite." }],
    globalSetup: ["tests/global-setup.ts"],
    include: ["tests/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    restoreMocks: true,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // The entrypoint and the command wiring split out of it run only through dist/cli.js
      // subprocesses (tests/cli), which v8 coverage does not see.
      exclude: ["src/cli.ts", "src/cli/program.ts", "src/cli/invocation.ts", "src/cli/options.ts", "src/cli/help.ts", "src/**/model.ts"],
      thresholds: {
        statements: 80,
        branches: 70,
        functions: 85,
        lines: 80,
      },
    },
  },
});
