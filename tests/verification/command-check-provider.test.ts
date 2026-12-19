import { realpath, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NodeProcessRunner } from "../../src/adapters/platform/process/node-process-runner.js";
import { CommandCheckProvider } from "../../src/adapters/verification/command-check-provider.js";
import type { ChangedLines, CheckRequest } from "../../src/domain/verification/checks.js";
import { runFullCheck } from "../helpers/full-check.js";
import { createTempRepository } from "../helpers/temp-repository.js";

// The tools are this repository's own installed Vitest and TypeScript, reached through a
// node_modules link at the root of a temporary workspace, as a package manager installs them.
const installed = resolve("node_modules");
const provider = new CommandCheckProvider(new NodeProcessRunner());

const commands = {
  format_command: ["prettier --check ."],
  typecheck_command: ["tsc --noEmit -p ."],
  test_command: ["vitest run --root . --dir src"],
};

const workspace = {
  "package.json": JSON.stringify({ private: true, workspaces: ["packages/*"] }),
  "packages/web/package.json": JSON.stringify({ name: "web", private: true, type: "module" }),
  "packages/web/tsconfig.json": JSON.stringify({
    compilerOptions: { strict: true, noEmit: true, module: "nodenext", target: "es2022", types: [] },
    include: ["src/sum.ts"],
  }),
  "packages/web/src/sum.ts": "export function sum(a: number, b: number): number {\n  return a + b;\n}\n",
  "packages/web/src/sum.test.ts": [
    'import { expect, it } from "vitest";',
    'import { sum } from "./sum.js";',
    "",
    'it("adds", () => {',
    "  expect(sum(1, 2)).toBe(3);",
    "});",
    "",
  ].join("\n"),
};

let root: string;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  const repository = await createTempRepository(workspace);
  root = await realpath(repository.root);
  cleanup = repository.cleanup;
  await symlink(installed, join(root, "node_modules"), "junction");
});

afterEach(async () => {
  await cleanup();
});

function request(params: CheckRequest["params"], changed: Readonly<Record<string, ChangedLines>> = { "packages/web/src/sum.ts": "all" }): CheckRequest {
  return {
    repositoryRoot: root,
    unitRoot: "packages/web",
    params: { tool_dir: "node_modules/.bin", ...params },
    inputs: commands,
    changes: { base: null, baseRef: null, files: new Map(Object.entries(changed)), deleted: [], staged: false },
  };
}

describe("command checks against real tools", () => {
  it("runs a workspace package's tools from the node_modules of a directory above it", async () => {
    await expect(provider.run("command", request({ input: "test_command" }))).resolves.toMatchObject({
      status: "passed",
      summary: "vitest run --root . --dir src passed",
    });
    await expect(provider.run("command", request({ input: "typecheck_command" }))).resolves.toMatchObject({ status: "passed" });
  });

  it("fails with the tool's own output when the tool fails", async () => {
    await writeFile(join(root, "packages/web/src/sum.ts"), 'export function sum(a: number, b: number): number {\n  return "a";\n}\n');

    const outcome = await provider.run("command", request({ input: "typecheck_command" }));

    expect(outcome).toMatchObject({ status: "failed", summary: "tsc --noEmit -p . failed" });
    expect(outcome.details.join("\n")).toContain("TS2322");
  });

  it("reports a tool that is not installed as unable to run, never as a pass", async () => {
    const outcome = await provider.run("command", request({ input: "format_command" }));

    expect(outcome).toMatchObject({ status: "unavailable", summary: "prettier --check . could not run: the tool is not installed" });
    expect(outcome.details[0]).toContain("set format_command to the project's own command");
  });

  it("skips a disabled command and a change that leaves the unit alone", async () => {
    await expect(provider.run("command", { ...request({ input: "test_command" }), inputs: { test_command: ["disabled"] } }))
      .resolves.toMatchObject({ status: "skipped", summary: "Disabled" });
    await expect(provider.run("command", request({ input: "test_command" }, { "README.md": "all" })))
      .resolves.toMatchObject({ status: "skipped", summary: "Unit unchanged" });
  });

  it("runs the same command from the verify script, with the same verdicts", async () => {
    const unit = join(root, "packages/web");
    await symlink(installed, join(unit, "node_modules"), "junction");
    const full = { params: { tool_dir: "node_modules/.bin" }, inputs: commands };

    await expect(runFullCheck(unit, provider, "command", { ...full, params: { ...full.params, input: "test_command" } }))
      .resolves.toMatchObject({ code: 0 });
    const missing = await runFullCheck(unit, provider, "command", { ...full, params: { ...full.params, input: "format_command" } });
    expect(missing).toMatchObject({ code: 4 });
    expect("output" in missing ? missing.output : "").toContain("prettier --check .: the tool is not installed");
    await writeFile(join(unit, "src/sum.ts"), 'export function sum(a: number, b: number): number {\n  return "a";\n}\n');
    await expect(runFullCheck(unit, provider, "command", { ...full, params: { ...full.params, input: "typecheck_command" } }))
      .resolves.toMatchObject({ code: 1 });
    expect(provider.full("command", { ...full, params: { input: "test_command" }, inputs: { test_command: ["disabled"] } }))
      .toEqual({ kind: "skipped", reason: "Disabled" });
  });
});
