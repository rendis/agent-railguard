import { describe, expect, it } from "vitest";
import { NodeProcessRunner } from "../../src/adapters/platform/process/node-process-runner.js";
import { CommandCheckProvider } from "../../src/adapters/verification/command-check-provider.js";
import { createTempRepository } from "../helpers/temp-repository.js";

const provider = new CommandCheckProvider(new NodeProcessRunner());

describe.each([
  {
    tool: "PIT",
    path: "src/main/java/demo/Sum.java",
    params: { format: "pit", source_root: "src/main/java" },
    empty: "<mutations/>",
    survivor: "<mutations><mutation detected='false' status='SURVIVED'><sourceFile>Sum.java</sourceFile>" +
      "<mutatedClass>demo.Sum</mutatedClass><lineNumber>2</lineNumber></mutation></mutations>",
  },
  {
    tool: "Stryker",
    path: "src/sum.ts",
    params: {},
    empty: '{"schemaVersion":"2","files":{}}',
    survivor: '{"schemaVersion":"2","files":{"src/sum.ts":{"mutants":[{"status":"Survived","location":{"start":{"line":2}}}]}}}',
  },
])("$tool mutation evidence", ({ path, params, empty, survivor }) => {
  async function judge(report?: string, line = 2, exit = 0) {
    const repository = await createTempRepository({ [path]: "// addition\n// implementation\n", evidence: report ?? "" });
    try {
      const command = report === undefined ? "true" : `cp evidence {reports}/result && exit ${exit}`;
      return await provider.run("command-mutation", {
        repositoryRoot: repository.root, unitRoot: ".",
        params: { ...params, input: "mutation_command", report: "{reports}/result", sources: "^src/" },
        inputs: { mutation_command: [command] },
        changes: { base: null, baseRef: null, files: new Map([[path, new Set([line])]]), deleted: [], staged: false },
      });
    } finally {
      await repository.cleanup();
    }
  }

  it("requires a readable report even when the command succeeds", async () => {
    for (const report of [undefined, "", survivor.slice(0, -1), params.format === "pit" ? "<report/>" : '{}']) {
      await expect(judge(report)).resolves.toMatchObject({ status: "failed" });
    }
  });

  it("rejects an unknown status instead of counting a kill", async () => {
    await expect(judge(survivor.replace(/SURVIVED|Survived/u, "Unknown"))).resolves.toMatchObject({ status: "failed" });
  });

  it("requires a completed mutation run", async () => {
    await expect(judge(survivor.replace("SURVIVED", "NOT_STARTED").replace("Survived", "Pending")))
      .resolves.toMatchObject({ status: "failed" });
  });

  it("accepts zero mutations only when the command succeeds", async () => {
    await expect(judge(empty)).resolves.toMatchObject({ status: "passed" });
    await expect(judge(empty, 2, 1)).resolves.toMatchObject({ status: "failed" });
  });

  it("fails only for survivors on changed lines", async () => {
    await expect(judge(survivor)).resolves.toMatchObject({ status: "failed", details: [expect.stringContaining(path + ":2")] });
    await expect(judge(survivor, 1)).resolves.toMatchObject({ status: "passed" });
  });

  it("cannot exclude an unlocated survivor from changed lines", async () => {
    const unlocated = survivor.replace("<lineNumber>2</lineNumber>", "").replace('"line":2', "");
    await expect(judge(unlocated)).resolves.toMatchObject({ status: "failed" });
  });
});
