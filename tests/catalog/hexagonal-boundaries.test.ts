import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";
import { createTempRepository } from "../helpers/temp-repository.js";

async function example(stack: string): Promise<string> {
  const path = `skills/develop-hexagonal-service/references/stacks/${stack}.md`;
  const block = /```\w+\n([\s\S]+?)\n```/u.exec(await readFile(path, "utf8"));
  if (!block?.[1]) throw new Error(`Missing configuration example in ${path}`);
  return block[1];
}

describe("hexagonal boundary examples", () => {
  it.each([
    ["../adapters/secondary/warehouse", 1],
    ["@app/adapters/secondary/warehouse", 1],
    ["@app/domain/order", 0],
  ] as const)("checks the application's type-only import from %s", async (source, status) => {
    const repo = await createTempRepository({
      "rules.cjs": `module.exports = {\n${await example("typescript")}\n};`,
      "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@app/*": ["./src/*"] } } }),
      "src/application/order.ts": `import type { Order } from '${source}'; export type Input = Order;`,
      "src/adapters/secondary/warehouse.ts": "export interface Order { id: string }",
      "src/domain/order.ts": "export interface Order { id: string }",
    });
    try {
      const cli = resolve("node_modules/dependency-cruiser/bin/dependency-cruise.mjs");
      const result = spawnSync(process.execPath, [cli, "src", "--config", "rules.cjs"], {
        cwd: repo.root, encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(status);
      if (status === 1) expect(result.stdout + result.stderr).toContain("application-sees-only-domain");
    } finally {
      await repo.cleanup();
    }
  });

  it("includes external drivers in the Python import graph and forbids them in both core layers", async () => {
    expect(parse(await example("python"))).toMatchObject({
      tool: {
        importlinter: {
          include_external_packages: true,
          contracts: expect.arrayContaining([expect.objectContaining({
            type: "forbidden",
            source_modules: expect.arrayContaining(["mypkg.application", "mypkg.domain"]),
            forbidden_modules: expect.arrayContaining(["pymongo", "sqlalchemy"]),
          })]),
        },
      },
    });
  });
});
