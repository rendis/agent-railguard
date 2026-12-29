import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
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
  coverage_command: [
    "vitest run --root . --dir src --coverage.enabled --coverage.provider=v8 '--coverage.include=src/**' --coverage.reporter=lcov --coverage.reportsDirectory={reports}",
  ],
  e2e_command: ["vitest run --root . --dir src --reporter=junit --outputFile={reports}/junit.xml"],
};
const sources = "^src/.*(?<!\\.test)\\.ts$";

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
  execFileSync("git", ["init", "-q"], { cwd: root });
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
  it("runs an exit-status check without allocating report storage", async () => {
    const check = { ...request({ input: "lint_command" }), inputs: { lint_command: ["test -f src/sum.ts"] } };
    await expect(provider.run("command", check)).resolves.toMatchObject({ status: "passed" });
    const env = { TMPDIR: join(root, "absent") };
    await expect(runFullCheck(join(root, check.unitRoot), provider, "command", check, env)).resolves.toMatchObject({ code: 0 });
  });

  it("keeps the source filter of a custom command that takes changed paths", async () => {
    const check = request({ input: "lint_command", sources: "^src/" }, {
      "packages/web/src/sum.ts": "all", "packages/web/README.md": "all",
    });
    await expect(provider.run("command", {
      ...check, inputs: { lint_command: ["test {changed_ranges} = src/sum.ts"] },
    })).resolves.toMatchObject({ status: "passed" });
  });

  it("runs a workspace package's tools from the node_modules of a directory above it", async () => {
    await expect(provider.run("command", request({ input: "test_command" }))).resolves.toMatchObject({
      status: "passed",
      summary: "vitest run --root . --dir src passed",
    });
    await expect(provider.run("command", request({ input: "typecheck_command" }))).resolves.toMatchObject({ status: "passed" });
  });

  it("checks types by default without leaving files that block the next commit", async () => {
    const catalog = parse(await readFile("railguard.yaml", "utf8")) as {
      catalog: Record<string, Record<string, { inputs: { typecheck_command: { default: string[] } } }>>;
    };
    const typecheck_command = catalog.catalog["verification-profiles"]!["typescript-quality"]!.inputs.typecheck_command.default;
    const check = { ...request({ input: "typecheck_command" }), inputs: { typecheck_command } };
    await expect(provider.run("command", check)).resolves.toMatchObject({ status: "passed" });
    const files = execFileSync("git", ["ls-files", "--others", "packages"], { cwd: root, encoding: "utf8" });
    expect(files).not.toContain("tsbuildinfo");

    // A solution file compiles nothing itself: its references are what must be checked.
    const web = join(root, "packages/web");
    await rename(join(web, "tsconfig.json"), join(web, "tsconfig.app.json"));
    await writeFile(join(web, "tsconfig.json"), JSON.stringify({ files: [], references: [{ path: "./tsconfig.app.json" }] }));
    await expect(provider.run("command", check)).resolves.toMatchObject({ status: "passed" });
    await writeFile(join(web, "src/sum.ts"), 'export const sum: number = "a";\n');
    await expect(provider.run("command", check)).resolves.toMatchObject({ status: "failed" });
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

  it.skipIf(process.platform === "win32")("does not run a project's tool from outside the project", async () => {
    const machine = join(root, "machine");
    await mkdir(machine);
    for (const name of ["prettier", "tsc"]) await writeFile(join(machine, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const outer = new CommandCheckProvider(new NodeProcessRunner(() => ({ ...process.env, PATH: `${machine}:${process.env.PATH ?? ""}` })));
    const params = { tool_dir: "node_modules/.bin", project_tools: "prettier tsc", input: "format_command" };

    const outcome = await outer.run("command", request(params));
    expect(outcome).toMatchObject({ status: "unavailable", summary: "prettier --check . could not run: the tool is not installed" });
    expect(outcome.details.join("\n")).toContain("prettier is not installed in this project");
    const full = { params, inputs: commands, unitRoot: "packages/web" };
    await expect(runFullCheck(join(root, "packages/web"), outer, "command", full, { PATH: `${machine}:${process.env.PATH ?? ""}` }))
      .resolves.toMatchObject({ code: 4, output: expect.stringContaining("prettier is not installed in this project") as string });

    // The project's own is used, wherever in the workspace it is installed.
    await expect(outer.run("command", request({ ...params, input: "typecheck_command" }))).resolves.toMatchObject({ status: "passed" });
    await writeFile(join(root, "packages/web/src/sum.ts"), 'export const sum: number = "a";\n');
    await expect(outer.run("command", request({ ...params, input: "typecheck_command" }))).resolves.toMatchObject({ status: "failed" });
  });

  it("names the tool a command lacks without running the command", async () => {
    const node = { tool_dir: "node_modules/.bin", project_tools: "eslint oxlint prettier tsc vitest" };
    const missing = async (command: string, params: CheckRequest["params"] = node) => (await provider.missing("command", {
      ...request({ ...params, input: "own" }), inputs: { own: [command] },
    }))?.tool ?? null;

    expect(await missing("vitest run")).toBeNull();
    expect(await missing("prettier --check .")).toBe("prettier");
    expect(await missing("if [ -f .oxlintrc.json ]; then oxlint; else eslint .; fi")).toBe("eslint or oxlint");
    expect(await missing("disabled")).toBeNull();
    // The project's own command, whose first word is all that can be known of it.
    expect(await missing("CI=1 railguard-missing-runner --ci")).toBe("railguard-missing-runner");
    expect(await missing("node -e 'process.exit(1)'")).toBeNull();
    expect(await missing("touch ran && false")).toBeNull();
    expect(existsSync(join(root, "packages/web/ran"))).toBe(false);
    expect(await missing("true", { requires: "railguard-missing-plugin --version" })).toBe("railguard-missing-plugin");
  });

  it.skipIf(process.platform === "win32")("needs the build tool and the scanner a unit would use", async () => {
    const unit = join(root, "packages/web");
    // A machine with nothing but a shell, whatever this one has installed.
    const machine = join(root, "machine");
    await mkdir(machine);
    await symlink("/bin/sh", join(machine, "sh"));
    const bare = new CommandCheckProvider(new NodeProcessRunner(() => ({ PATH: machine })));
    const missing = async (command: string, params: CheckRequest["params"] = {}) =>
      (await bare.missing("command", { ...request({ ...params, input: "own" }), inputs: { own: [command] } }))?.tool ?? null;
    const maven = 'if [ -f pom.xml ]; then "$mvn" test; else "$gradle" test; fi';

    expect(await missing("{osv-lockfiles} package-lock.json")).toBeNull();
    await writeFile(join(root, "package-lock.json"), "{}");
    expect(await missing("{osv-lockfiles} package-lock.json")).toBe("osv-scanner");
    expect(await missing(maven, { prelude: "{java-build}" })).toBe("gradle");
    await writeFile(join(unit, "pom.xml"), "<project/>");
    expect(await missing(maven, { prelude: "{java-build}" })).toBe("mvn");
    await writeFile(join(root, "mvnw"), "#!/bin/sh\n", { mode: 0o755 });
    expect(await missing(maven, { prelude: "{java-build}" })).toBeNull();
  });

  it("reads a missing tool that another command dispatches to, such as a Cargo plugin, the same way", async () => {
    const plugin = { input: "test_command", requires: "railguard-missing-plugin --version" };

    const outcome = await provider.run("command", request(plugin));
    expect(outcome).toMatchObject({ status: "unavailable" });
    expect(outcome.details).toContain("railguard-missing-plugin --version failed: the tool is not installed");
    await expect(runFullCheck(join(root, "packages/web"), provider, "command", { params: plugin, inputs: commands }))
      .resolves.toMatchObject({ code: 4 });
  });

  it("skips a disabled command and a change that leaves the unit alone", async () => {
    await expect(provider.run("command", { ...request({ input: "test_command" }), inputs: { test_command: ["disabled"] } }))
      .resolves.toMatchObject({ status: "skipped", summary: "Disabled" });
    await expect(provider.run("command", request({ input: "test_command" }, { "README.md": "all" })))
      .resolves.toMatchObject({ status: "skipped", summary: "Unit unchanged" });
  });

  it("runs a unit whose inherited root file changed, such as the workspace lockfile", async () => {
    await expect(provider.run("command", { ...request({ input: "test_command" }, { "package.json": "all" }), inheritedChange: true }))
      .resolves.toMatchObject({ status: "passed" });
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
    // The project's command runs as in its own shell, where an unset variable is empty.
    const unset = { ...full, params: { input: "lint_command" }, inputs: { lint_command: ["test -z \"$RAILGUARD_UNSET_VARIABLE\""] } };
    await expect(provider.run("command", { ...request({ input: "lint_command" }), inputs: unset.inputs })).resolves.toMatchObject({ status: "passed" });
    await expect(runFullCheck(unit, provider, "command", unset)).resolves.toMatchObject({ code: 0 });
  });

  it("runs a build's wrapper from the root of a multi-project build, or the installed tool without one", async () => {
    const unit = join(root, "packages/web");
    const inputs = { build_command: ["if [ -f pom.xml ]; then exit 3; else {nearest:buildw|false} > used.txt; fi"] };
    const build = { params: { input: "build_command" }, inputs, unitRoot: "packages/web" };

    await expect(provider.run("command", { ...request(build.params), inputs })).resolves.toMatchObject({ status: "failed", summary: "build_command failed" });
    await writeFile(join(root, "buildw"), "#!/bin/sh\necho wrapper\n");
    await chmod(join(root, "buildw"), 0o755);
    await expect(provider.run("command", { ...request(build.params), inputs })).resolves.toMatchObject({ status: "passed", summary: "build_command passed" });
    expect(await readFile(join(unit, "used.txt"), "utf8")).toBe("wrapper\n");
    await rm(join(unit, "used.txt"));
    // A standalone step gets the same unit root as the changed check.
    await expect(runFullCheck(unit, provider, "command", build)).resolves.toMatchObject({ code: 0 });
    expect(await readFile(join(unit, "used.txt"), "utf8")).toBe("wrapper\n");
    // An exported project nested in another checkout must stop at its own root.
    await expect(runFullCheck(unit, provider, "command", { ...build, unitRoot: "." })).resolves.toMatchObject({ code: 1 });
  });

  it("never expands template tokens in a wrapper's location", async () => {
    const unitRoot = "projects/{reports}/{changed_diff}";
    const dir = join(root, unitRoot);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "buildw"), "#!/bin/sh\necho done > result\n", { mode: 0o755 });
    const build = { params: { input: "build" }, inputs: { build: ["{nearest:buildw|false}"] } };
    const check = { ...request(build.params, { [unitRoot + "/pom.xml"]: "all" }), ...build, unitRoot };
    await expect(provider.run("command", check)).resolves.toMatchObject({ status: "passed" });
    expect(await readFile(join(dir, "result"), "utf8")).toBe("done\n");
    await expect(runFullCheck(dir, provider, "command", build)).resolves.toMatchObject({ code: 0 });
  });
});

describe("changed-line coverage and end-to-end evidence from real reports", () => {
  const coverage = (changed: Readonly<Record<string, ChangedLines>>, inputs: CheckRequest["inputs"] = {}) =>
    provider.run("command-coverage", {
      ...request({ input: "coverage_command", format: "lcov", report: "{reports}/lcov.info", sources, changed_min: 80 }, changed),
      inputs: { ...commands, ...inputs },
    });

  it("measures only the changed source lines, with the core held to its own threshold", async () => {
    await writeFile(join(root, "packages/web/src/sum.ts"), [
      "export function sum(a: number, b: number): number {",
      "  if (a < 0) {",
      "    return -1;",
      "  }",
      "  return a + b;",
      "}",
      "",
    ].join("\n"));

    await expect(coverage({ "packages/web/src/sum.ts": new Set([5]), "packages/web/src/sum.test.ts": "all" }))
      .resolves.toMatchObject({ status: "passed", summary: "Changed-line coverage: core n/a, other 100.0% (1/1)" });
    const uncovered = await coverage({ "packages/web/src/sum.ts": new Set([2, 3]) }, { core_paths: ["src"] });
    expect(uncovered).toMatchObject({ status: "failed", summary: "Changed-line coverage: core 50.0% (1/2), other n/a" });
    expect(uncovered.details).toContain("src/sum.ts: uncovered lines 3");
    await expect(coverage({ "packages/web/src/sum.ts": new Set([2, 3]) }, { core_paths: ["packages/web/src"] }))
      .resolves.toMatchObject({ status: "failed", summary: "Changed-line coverage: core 50.0% (1/2), other n/a" });
    await expect(coverage({ "packages/web/src/sum.ts": new Set([5]) }, { core_paths: ["src/domain"] }))
      .resolves.toMatchObject({ status: "failed", summary: "core_paths names no path in the unit: src/domain" });
  });

  it.each([
    ["lcov", "SF:src/sum.ts\nDA:1,1\nDA:2,0\nBRDA:1,0,0,1\nBRDA:1,0,1,-\nend_of_record"],
    ["cobertura", '<coverage><packages><package><classes><class filename="src/sum.ts"><lines><line number="1" hits="1" branch="true" condition-coverage="50% (1/2)"/><line number="2" hits="0"/></lines></class></classes></package></packages></coverage>'],
    ["jacoco", '<report><package name="src"><sourcefile name="sum.ts"><line nr="1" ci="2" cb="1" mb="1"/><line nr="2" ci="0"/></sourcefile></package></report>'],
  ])("enforces independent %s line and branch floors locally and in CI", async (format, report) => {
    const unit = join(root, "packages/web");
    await writeFile(join(unit, "report"), report);
    const run = async (core: number, branch: number, status: "passed" | "failed") => {
      const check = {
        ...request({ input: "coverage_command", format, report: "{reports}/coverage", sources }),
        inputs: { coverage_command: ["cp report {reports}/coverage"], core_paths: ["src"], core_min: [String(core)], branch_min: [String(branch)] },
      };
      await expect(provider.run("command-coverage", check)).resolves.toMatchObject({ status });
      await expect(runFullCheck(unit, provider, "command-coverage", check)).resolves.toMatchObject({ code: status === "passed" ? 0 : 1 });
    };
    await run(50, 50, "passed");
    await run(51, 50, "failed");
    await run(50, 51, "failed");
  });

  it("cannot use four covered test lines to offset a single uncovered production line", async () => {
    const unit = join(root, "packages/web");
    await writeFile(join(unit, "report"), [
      "SF:src/sum.ts", "DA:1,0", "end_of_record",
      "SF:src/sum.test.ts", "DA:1,1", "DA:2,1", "DA:3,1", "DA:4,1", "end_of_record",
    ].join("\n"));
    const check = {
      ...request({ input: "coverage_command", format: "lcov", report: "{reports}/coverage", sources }),
      inputs: { coverage_command: ["cp report {reports}/coverage"] },
    };
    await expect(provider.run("command-coverage", check)).resolves.toMatchObject({ status: "failed" });
    await expect(runFullCheck(unit, provider, "command-coverage", check)).resolves.toMatchObject({
      code: 1, output: expect.stringContaining("Other lines: 0/1"),
    });
  });

  it.each(["lcov", "cobertura", "jacoco"])("uses the same eligible %s files for lines and branches", async format => {
    const unit = join(root, "packages/web");
    await mkdir(join(unit, "src/child"));
    await writeFile(join(unit, ".gitignore"), "src/ignored.ts\n");
    for (const name of ["ignored", "excluded", "child/nested"]) {
      await writeFile(join(unit, "src", name + ".ts"), "export const extra = 1;\n");
    }
    const foreign = ["sum.test", "child/nested", "excluded", "ignored", "nonexistent"];
    const check = {
      ...request({ input: "coverage_command", format, report: "{reports}/coverage", sources }),
      nestedUnits: ["src/child"],
      inputs: {
        coverage_command: ["cp report {reports}/coverage"], coverage_exclude: ["src/excluded.ts"],
        branch_min: ["80"], other_min: ["100"],
      },
    };
    for (const hit of [0, 1]) {
      const entries = ["sum", ...foreign].map(name => {
        const branch = name === "sum" ? hit : 1 - hit;
        const line = name === "sum" ? 1 : 1 - hit;
        if (format === "lcov") return `SF:src/${name}.ts\nDA:1,${line}\nBRDA:1,0,0,${branch}\nend_of_record\n`;
        if (format === "jacoco") return `<sourcefile name="${name}.ts"><line nr="1" ci="${line}" cb="${branch}" mb="${1 - branch}"/></sourcefile>`;
        return `<class filename="src/${name}.ts"><lines><line number="1" hits="${line}" branch="true" condition-coverage="${100 * branch}% (${branch}/1)"/></lines></class>`;
      }).join("");
      const report = format === "lcov" ? entries : format === "jacoco" ? `<report><package name="src">${entries}</package></report>`
        : `<coverage><packages><package><classes>${entries}</classes></package></packages></coverage>`;
      await writeFile(join(unit, "report"), report);
      await expect(provider.run("command-coverage", check)).resolves.toMatchObject({ status: hit ? "passed" : "failed" });
      await expect(runFullCheck(unit, provider, "command-coverage", check)).resolves.toMatchObject({
        code: hit ? 0 : 1, output: expect.stringContaining(`Branches: ${hit}/1`),
      });
    }
  });

  it("rejects a configured core root with no measured lines even when other files pass", async () => {
    const unit = join(root, "packages/web");
    await mkdir(join(unit, "src/core"));
    const check = {
      ...request({ input: "coverage_command", format: "lcov", report: "{reports}/coverage", sources }),
      inputs: { core_paths: ["src/core"], coverage_command: ["printf 'SF:src/sum.ts\\nDA:1,1\\nend_of_record' > {reports}/coverage"] },
    };
    await expect(runFullCheck(unit, provider, "command-coverage", check)).resolves.toMatchObject({code: 1});
  });

  it("fails full coverage when an unloaded implementation is absent, excluding nested units and explicit exceptions", async () => {
    const unit = join(root, "packages/web");
    const check = {
      ...request({ input: "coverage_command", format: "lcov", report: "{reports}/coverage", sources }),
      nestedUnits: ["src/child"],
      inputs: { coverage_exclude: ["src/types.ts", "src/index.ts"], coverage_command: ["printf 'SF:src/sum.ts\\nDA:1,1\\nend_of_record' > {reports}/coverage"] },
    };
    await writeFile(join(unit, "src/types.ts"), "export interface Price { value: number }");
    await writeFile(join(unit, "src/index.ts"), 'export * from "./sum";');
    await expect(provider.run("command-coverage", {
      ...check,
      changes: { ...check.changes, files: new Map([["packages/web/src/types.ts", "all"]]) },
    })).resolves.toMatchObject({ status: "skipped" });
    await mkdir(join(unit, "src/child"));
    await writeFile(join(unit, "src/child/a.ts"), "export const value = 2;");
    await expect(runFullCheck(unit, provider, "command-coverage", check)).resolves.toMatchObject({ code: 0 });
    await writeFile(join(unit, "src/unused.ts"), "export const value = 2;");
    await expect(runFullCheck(unit, provider, "command-coverage", check)).resolves.toMatchObject({
      code: 1, output: expect.stringContaining("src/unused.ts"),
    });
  });

  it("reports missing branch evidence instead of substituting lines", async () => {
    const check = {
      ...request({ input: "coverage_command", format: "lcov", report: "{reports}/coverage", sources }),
      inputs: { coverage_command: ["printf 'SF:src/sum.ts\\nDA:1,1\\nend_of_record' > {reports}/coverage"], branch_min: ["10"] },
    };
    await expect(provider.run("command-coverage", check)).resolves.toMatchObject({ status: "unavailable" });
    await expect(runFullCheck(join(root, "packages/web"), provider, "command-coverage", check)).resolves.toMatchObject({ code: 4 });
  });

  it("fails a changed source that the report leaves out, and skips a change without sources", async () => {
    await writeFile(join(root, "packages/web/src/unused.ts"), "export const unused = 1;\n");
    const narrow = { coverage_command: [commands.coverage_command[0]!.replace("'--coverage.include=src/**'", "'--coverage.include=src/sum.ts'")] };

    const outcome = await coverage({ "packages/web/src/unused.ts": "all" }, narrow);
    expect(outcome.status).toBe("failed");
    expect(outcome.details[0]).toContain("src/unused.ts: not in the coverage report");
    await expect(coverage({ "packages/web/src/sum.test.ts": "all" })).resolves.toMatchObject({ status: "skipped", summary: "No changed source file" });
    // A change that only deleted lines leaves nothing to cover.
    await expect(coverage({ "packages/web/src/sum.ts": new Set() })).resolves.toMatchObject({ status: "skipped", summary: "No changed source file" });
    // Tests that failed measured nothing trustworthy, even with a full report.
    const failing = await coverage({ "packages/web/src/sum.ts": "all" }, { coverage_command: [`${commands.coverage_command[0]!}; exit 1`] });
    expect(failing.status).toBe("failed");
  });

  it.each([
    "<testsuite><!-- <testcase/> --></testsuite>",
    '<testsuites errors="1"><testsuite><testcase/></testsuite></testsuites>',
    '<testsuite testcase="not a test"/>',
    "<testsuite><testcase/><testcase><error/></testcase></testsuite>",
    "<testsuite><testcase/><testcase><failure/></testcase></testsuite>",
    "<testsuite><testcase/>",
  ])("rejects false JUnit passes locally and in CI: %s", async (xml) => {
    const run = {
      ...request({ input: "e2e_command", report: "{reports}/junit.xml" }),
      inputs: { e2e_command: [`printf '%s' '${xml}' > {reports}/junit.xml; exit 0`] },
    };
    await expect(provider.run("command-e2e", run)).resolves.toMatchObject({ status: "failed" });
    await expect(runFullCheck(root, provider, "command-e2e", run)).resolves.toMatchObject({ code: 1 });
  });

  it("passes end-to-end suites only when a test passed, and never when every test skipped", async () => {
    const e2e = () => provider.run("command-e2e", request({ input: "e2e_command", report: "{reports}/junit.xml" }));

    await expect(e2e()).resolves.toMatchObject({ status: "passed", summary: "End-to-end suites passed: 1 test(s), 0 skipped" });
    // A directory of JUnit files, as Maven's Surefire and Failsafe write them, counts as one run;
    // Failsafe's summary beside them is no test report.
    const surefire = `${commands.e2e_command[0]!.replace("{reports}/junit.xml", "{reports}/junit/TEST-a.xml")} && cp {reports}/junit/TEST-a.xml {reports}/junit/TEST-b.xml && printf '<failsafe-summary><skipped>0</skipped></failsafe-summary>' > {reports}/junit/failsafe-summary.xml`;
    await expect(provider.run("command-e2e", {
      ...request({ input: "e2e_command", report: "{reports}/junit" }),
      inputs: { e2e_command: [surefire] },
    })).resolves.toMatchObject({ status: "passed", summary: "End-to-end suites passed: 2 test(s), 0 skipped" });
    await writeFile(join(root, "packages/web/src/sum.test.ts"), 'import { it } from "vitest";\n\nit.skip("needs a browser", () => {});\n');
    await expect(e2e()).resolves.toMatchObject({ status: "unavailable", summary: "Every end-to-end test was skipped" });

    const unit = join(root, "packages/web");
    // Vitest keeps its cache in the unit's node_modules; the verify script needs the tools there.
    await rm(join(unit, "node_modules"), { recursive: true, force: true });
    await symlink(installed, join(unit, "node_modules"), "junction");
    const full = { params: { tool_dir: "node_modules/.bin", input: "e2e_command", report: "{reports}/junit.xml" }, inputs: commands };
    await expect(runFullCheck(unit, provider, "command-e2e", full)).resolves.toMatchObject({ code: 4 });
    await writeFile(join(unit, "src/sum.test.ts"), 'import { expect, it } from "vitest";\n\nit("adds", () => { expect(1 + 2).toBe(3); });\n');
    await expect(runFullCheck(unit, provider, "command-e2e", { params: { ...full.params, report: "{reports}/junit" }, inputs: { e2e_command: [surefire] } }))
      .resolves.toMatchObject({ code: 0 });
    const passed = await runFullCheck(unit, provider, "command-e2e", full);
    expect(passed).toMatchObject({ code: 0 });
    expect("output" in passed ? passed.output : "").toContain("End-to-end suites passed: 1 test(s), 0 skipped");
  });
});

// What StrykerJS 10.2 with its Vitest runner reported for `--mutate src/sum.ts:2-3`, trimmed to the
// fields the reader uses.
const strykerReport = JSON.stringify({
  schemaVersion: "1.0",
  thresholds: { high: 80, low: 60 },
  files: {
    "src/sum.ts": {
      language: "typescript",
      source: "",
      mutants: [
        { id: "0", mutatorName: "ConditionalExpression", replacement: "true", status: "Survived", location: { start: { line: 2, column: 7 }, end: { line: 2, column: 13 } } },
        { id: "1", mutatorName: "ConditionalExpression", replacement: "false", status: "Killed", location: { start: { line: 2, column: 7 }, end: { line: 2, column: 13 } } },
        { id: "2", mutatorName: "EqualityOperator", replacement: "a <= 0", status: "NoCoverage", location: { start: { line: 3, column: 7 }, end: { line: 3, column: 13 } } },
        { id: "3", mutatorName: "EqualityOperator", replacement: "a > 0", status: "Survived", location: { start: { line: 9, column: 7 }, end: { line: 9, column: 13 } } },
      ],
    },
  },
});

describe("mutation of changed lines", () => {
  it("keeps replacement syntax in a source path literal when passing changed ranges", async () => {
    const file = "src/a$&b.ts";
    await writeFile(join(root, "packages/web", file), "export const test = true;\n");
    const result = await provider.run("command-mutation", {
      ...request({ input: "mutation_command", sources }, { ["packages/web/" + file]: "all" }),
      inputs: { mutation_command: ["printf '%s' {changed_ranges} > ranges.txt"] },
    });
    expect(result.status).toBe("passed");
    expect(await readFile(join(root, "packages/web/ranges.txt"), "utf8")).toBe(file);
  });

  it("mutates only the changed source lines and fails on the mutants that live there", async () => {
    await writeFile(join(root, "stryker-report.json"), strykerReport);
    const inputs = {
      mutation_command: ["printf '%s' {changed_ranges} > ranges.txt && mkdir -p reports/mutation && cp ../../stryker-report.json reports/mutation/mutation.json"],
    };
    const mutation = (changed: Readonly<Record<string, ChangedLines>>) => provider.run("command-mutation", {
      ...request({ input: "mutation_command", report: "reports/mutation/mutation.json", sources }, changed),
      inputs,
    });

    const outcome = await mutation({ "packages/web/src/sum.ts": new Set([2, 3, 4]), "packages/web/src/sum.test.ts": "all" });

    expect(await readFile(join(root, "packages/web/ranges.txt"), "utf8")).toBe("src/sum.ts:2-4");
    expect(outcome).toMatchObject({
      status: "failed",
      summary: "2 mutant(s) on changed lines survived",
      details: [
        "src/sum.ts:2: ConditionalExpression (true) survived",
        "src/sum.ts:3: EqualityOperator (a <= 0) no test runs it",
      ],
    });
    await expect(mutation({ "packages/web/src/sum.ts": new Set([5]) }))
      .resolves.toMatchObject({ status: "passed", summary: "No surviving mutants reported on changed lines" });
    await expect(mutation({ "packages/web/src/sum.test.ts": "all" }))
      .resolves.toMatchObject({ status: "skipped", summary: "No changed source file" });
    expect(provider.full("command-mutation", { params: { input: "mutation_command" }, inputs })).toMatchObject({ kind: "skipped" });
  });

  it("hands a diff-taking tool the changed lines as a diff, and goes by its exit status without a report", async () => {
    const mutation = (status: number, changed: Readonly<Record<string, ChangedLines>>) => provider.run("command-mutation", {
      ...request({ input: "mutation_command", sources }, changed),
      inputs: { mutation_command: [`cp {changed_diff} change.diff; exit ${status}`] },
    });

    await expect(mutation(2, { "packages/web/src/sum.ts": new Set([2, 3]) })).resolves.toMatchObject({ status: "failed" });
    expect(await readFile(join(root, "packages/web/change.diff"), "utf8"))
      .toBe("--- a/src/sum.ts\n+++ b/src/sum.ts\n@@ -1,0 +2,2 @@\n+  return a + b;\n+}\n");
    await expect(mutation(0, { "packages/web/src/sum.ts": "all" }))
      .resolves.toMatchObject({ status: "passed", summary: "Mutation command passed" });
    expect(await readFile(join(root, "packages/web/change.diff"), "utf8")).toMatch(/^@@ -0,0 \+1,3 @@$/mu);
  });

  it("tells a command that it judges a change, and leaves the verify script without it", async () => {
    const set = { test_command: ['[ "${RAILGUARD_CHANGED:-}" = 1 ]'] };
    const unset = { test_command: ['[ -z "${RAILGUARD_CHANGED:-}" ]'] };
    const changed = (inputs: typeof set) => provider.run("command", { ...request({ input: "test_command" }, { "packages/web/src/sum.ts": "all" }), inputs });
    const script = (inputs: typeof set) => runFullCheck(join(root, "packages/web"), provider, "command", { params: { input: "test_command" }, inputs });

    await expect(changed(set)).resolves.toMatchObject({ status: "passed" });
    await expect(changed(unset)).resolves.toMatchObject({ status: "failed" });
    expect(await script(unset)).toMatchObject({ code: 0 });
    expect(await script(set)).toMatchObject({ code: 1 });
  });

  it("runs a check's prelude before its command, and reads a step it skips as skipped with its reason", async () => {
    const check = (prelude: string, command = '[ "$found" = yes ]') => ({ params: { input: "test_command", prelude }, inputs: { test_command: [command] } });
    const changed = (prelude: string, command?: string) => provider.run("command", { ...request({ input: "test_command" }), ...check(prelude, command) });
    const script = (prelude: string, command?: string) => runFullCheck(join(root, "packages/web"), provider, "command", check(prelude, command));

    await expect(changed("found=yes")).resolves.toMatchObject({ status: "passed" });
    await expect(changed("found=no")).resolves.toMatchObject({ status: "failed" });
    expect(await script("found=yes")).toMatchObject({ code: 0 });
    expect(await script("found=no")).toMatchObject({ code: 1 });
    // A skip ends the step before the command, which would fail here.
    await expect(changed('skip "Nothing of its own to run"', "exit 1")).resolves.toMatchObject({ status: "skipped", summary: "Nothing of its own to run" });
    const skipped = await script('skip "Nothing of its own to run"', "exit 1");
    expect(skipped).toMatchObject({ code: 0 });
    expect("output" in skipped ? skipped.output : "").toContain("Nothing of its own to run");
  });

  it("writes the diff's paths from the directory where the tool reads them, such as a Cargo workspace's root", async () => {
    const mutation = (diffRoot: string) => provider.run("command-mutation", {
      ...request({ input: "mutation_command", sources, diff_root: diffRoot }, { "packages/web/src/sum.ts": new Set([2]) }),
      inputs: { mutation_command: ["cp {changed_diff} change.diff"] },
    });

    await expect(mutation("echo ../../package.json")).resolves.toMatchObject({ status: "passed" });
    expect(await readFile(join(root, "packages/web/change.diff"), "utf8")).toMatch(/^\+\+\+ b\/packages\/web\/src\/sum\.ts$/mu);
    await expect(mutation("exit 1")).resolves.toMatchObject({ status: "unavailable" });
  });

  it("names the classes of changed JVM sources for tools that take classes", async () => {
    await expect(provider.run("command-mutation", {
      ...request({ input: "mutation_command", sources: "\\.java$", source_root: "src/main/java" }, {
        "packages/web/src/main/java/com/acme/Order.java": new Set([3]),
        "packages/web/src/main/java/Root.java": "all",
      }),
      inputs: { mutation_command: ["printf '%s' {changed_classes} > classes.txt"] },
    })).resolves.toMatchObject({ status: "passed" });
    expect(await readFile(join(root, "packages/web/classes.txt"), "utf8")).toBe("Root*,com.acme.Order*");
  });

  it("escapes glob characters in changed paths and refuses a path the file list cannot hold", async () => {
    const inputs = { mutation_command: ["printf '%s' {changed_ranges} > ranges.txt && mkdir -p reports/mutation && printf '{\"schemaVersion\":\"2\",\"files\":{}}' > reports/mutation/mutation.json"] };
    const mutation = (changed: Readonly<Record<string, ChangedLines>>) => provider.run("command-mutation", {
      ...request({ input: "mutation_command", report: "reports/mutation/mutation.json", sources }, changed),
      inputs,
    });

    await expect(mutation({ "packages/web/src/[id]/page.ts": new Set([1, 2]) })).resolves.toMatchObject({ status: "passed" });
    expect(await readFile(join(root, "packages/web/ranges.txt"), "utf8")).toBe("src/[[]id[]]/page.ts:1-2");
    await expect(mutation({ "packages/web/src/a,b.ts": new Set([1]) })).resolves.toMatchObject({ status: "unavailable" });
  });
});

