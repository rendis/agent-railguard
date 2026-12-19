import { execFile, execFileSync } from "node:child_process";
import { appendFile, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NodeChangeSetReader } from "../../src/adapters/platform/git/node-change-set-reader.js";
import { NodeProcessRunner } from "../../src/adapters/platform/process/node-process-runner.js";
import { GoCheckProvider } from "../../src/adapters/stack/go/go-check-provider.js";
import type { ChangeSet, CheckRequest } from "../../src/domain/verification/checks.js";
import { runFullCheck } from "../helpers/full-check.js";
import { createTempRepository } from "../helpers/temp-repository.js";

const execute = promisify(execFile);
const hasGo = (() => {
  try {
    execFileSync("go", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/**
 * A module with pre-existing debt (a failing test and an unformatted file in `internal/legacy`)
 * and a branch that changes only `internal/core/order`.
 */
describe.skipIf(!hasGo)("GoCheckProvider against a real module", () => {
  const process = new NodeProcessRunner();
  const provider = new GoCheckProvider(process);
  let root = "";
  let cleanup: () => Promise<void> = async () => undefined;
  let changes: ChangeSet;

  beforeAll(async () => {
    const created = await createTempRepository({
      "go.mod": "module example.com/svc\n\ngo 1.22\n",
      "internal/core/order/order.go": "package order\n\n// Total sums prices.\nfunc Total(prices []int) int {\n\tsum := 0\n\tfor _, price := range prices {\n\t\tsum += price\n\t}\n\treturn sum\n}\n",
      "internal/core/order/order_test.go": "package order\n\nimport \"testing\"\n\nfunc TestTotal(t *testing.T) {\n\tif Total([]int{1, 2}) != 3 {\n\t\tt.Fatal(\"total\")\n\t}\n}\n",
      "internal/legacy/legacy.go": "package legacy\n\nfunc Broken() int {   return 1 }\n",
      "internal/legacy/legacy_test.go": "package legacy\n\nimport \"testing\"\n\nfunc TestBroken(t *testing.T) { t.Fatal(\"pre-existing failure\") }\n",
    });
    cleanup = created.cleanup;
    root = await realpath(created.root);
    await git("init", "-q", "-b", "main");
    await git("add", "-A");
    await git("commit", "-qm", "legacy");
    await git("checkout", "-q", "-b", "feature");
    await appendFile(
      join(root, "internal/core/order/order.go"),
      "\n// Discount applies a percentage discount.\nfunc Discount(total, percent int) int {\n\tif percent > 100 {\n\t\treturn 0\n\t}\n\treturn total - total*percent/100\n}\n",
    );
    // Installed skills ship Go scripts under dot directories; Go and the checks ignore them.
    await mkdir(join(root, ".agents/skills/demo"), { recursive: true });
    await writeFile(join(root, ".agents/skills/demo/main.go"), "package main\nfunc main() {   }\n");
    changes = await new NodeChangeSetReader(process).read(root);
  }, 60_000);

  afterAll(async () => {
    await cleanup();
  });

  it("judges only the change: legacy formatting and failing tests do not block it", async () => {
    const format = await provider.run("go-format", request({ changes }));
    const test = await provider.run("go-test", request({ changes }));

    expect(format.status).toBe("passed");
    expect(test).toMatchObject({ status: "passed", summary: expect.stringContaining("./internal/core/order") });
  }, 120_000);

  it("measures changed lines with the tests of the packages that use them, and runs no other", async () => {
    await mkdir(join(root, "internal/api"), { recursive: true });
    await writeFile(join(root, "internal/api/api.go"), "package api\n\nimport \"example.com/svc/internal/core/order\"\n\n// Price discounts a total.\nfunc Price(total, percent int) int {\n\treturn order.Discount(total, percent)\n}\n");
    await writeFile(
      join(root, "internal/api/api_test.go"),
      "package api\n\nimport \"testing\"\n\nfunc TestPrice(t *testing.T) {\n\tif Price(200, 10) != 180 || Price(200, 150) != 0 {\n\t\tt.Fatal(\"price\")\n\t}\n}\n",
    );
    try {
      const outcome = await provider.run("go-coverage", request({
        changes: await new NodeChangeSetReader(process).read(root),
        params: { core_min: 100, changed_min: 80 },
        inputs: { core_packages: ["./internal/core/..."] },
      }));

      // internal/legacy neither uses the change nor is changed: its failing test does not run.
      expect(outcome).toMatchObject({ status: "passed", summary: expect.stringContaining("core 100.0%") });
      expect(outcome.details).not.toContain("Some tests failed; coverage only counts the tests that ran.");
    } finally {
      await rm(join(root, "internal/api"), { recursive: true });
    }
  }, 180_000);

  it("still reports the pre-existing debt through the verify script", async () => {
    const format = await runFullCheck(root, provider, "go-format");
    const test = await runFullCheck(root, provider, "go-test");

    expect(format).toMatchObject({ code: 1, output: expect.stringContaining("internal/legacy/legacy.go") });
    expect(format).toMatchObject({ output: expect.not.stringContaining(".agents") });
    expect(test).toMatchObject({ code: 1, output: expect.stringContaining("pre-existing failure") });
  }, 120_000);

  it("measures core and overall coverage and keeps the profile when asked", async () => {
    const profile = join(root, "..", "coverage.out");
    const coverage = await runFullCheck(root, provider, "go-coverage", {
      params: { core_min: 100, overall_min: 50 },
      inputs: { core_packages: ["./internal/core/..."], test_packages: ["./internal/core/..."] },
    }, { COVERAGE_PROFILE: profile });

    expect(coverage).toMatchObject({ code: 1, output: expect.stringContaining("Coverage: core 57.1% (4/7)") });
    expect(coverage).toMatchObject({ output: expect.stringContaining("core statements are below the required 100%") });
    expect(execFileSync("head", ["-1", profile], { encoding: "utf8" })).toBe("mode: set\n");
    await rm(profile);
  }, 120_000);

  it("requires coverage of changed lines and names the uncovered ones", async () => {
    const outcome = await provider.run("go-coverage", request({
      changes,
      params: { core_min: 100, changed_min: 80 },
      inputs: { core_packages: ["./internal/core/..."] },
    }));

    expect(outcome.status).toBe("failed");
    expect(outcome.details).toContain("internal/core/order/order.go: uncovered lines 13-17");

    await writeFile(
      join(root, "internal/core/order/discount_test.go"),
      "package order\n\nimport \"testing\"\n\nfunc TestDiscount(t *testing.T) {\n\tif Discount(200, 10) != 180 || Discount(200, 150) != 0 {\n\t\tt.Fatal(\"discount\")\n\t}\n}\n",
    );
    const covered = await provider.run("go-coverage", request({
      changes: await new NodeChangeSetReader(process).read(root),
      params: { core_min: 100, changed_min: 80 },
      inputs: { core_packages: ["./internal/core/..."] },
    }));
    expect(covered).toMatchObject({ status: "passed", summary: expect.stringContaining("core 100.0%") });
  }, 180_000);

  it("fails coverage when a changed package did not build instead of reading it as covered", async () => {
    await writeFile(join(root, "internal/core/order/broken.go"), "package order\n\nfunc Broken() int { return undefined }\n");
    try {
      const outcome = await provider.run("go-coverage", request({
        changes: await new NodeChangeSetReader(process).read(root),
        params: { core_min: 100, changed_min: 80 },
        inputs: { core_packages: ["./internal/core/..."] },
      }));

      expect(outcome).toMatchObject({ status: "failed", summary: "Coverage of changed files could not be measured" });
      expect(outcome.details).toContain("internal/core/order/order.go: its package did not build or its tests did not run");
    } finally {
      await rm(join(root, "internal/core/order/broken.go"));
    }
  }, 180_000);

  it("names changed files outside the measured packages", async () => {
    await mkdir(join(root, "tools/gen"), { recursive: true });
    await writeFile(join(root, "tools/gen/gen.go"), "package gen\n\nfunc Gen() int { return 1 }\n");
    try {
      const outcome = await provider.run("go-coverage", request({
        changes: await new NodeChangeSetReader(process).read(root),
        inputs: { core_packages: ["./internal/core/..."] },
      }));

      expect(outcome.summary).toContain("1 changed file(s) not measured");
      expect(outcome.details).toContain("tools/gen/gen.go: not measured, outside core_cover_packages and overall_cover_packages");
    } finally {
      await rm(join(root, "tools"), { recursive: true });
    }
  }, 180_000);

  it("skips generated files in changed-line coverage, lists them and still counts hand-written files", async () => {
    await mkdir(join(root, "internal/api"), { recursive: true });
    await writeFile(
      join(root, "internal/api/api.gen.go"),
      "// Code generated by apigen. DO NOT EDIT.\n\npackage api\n\nfunc Unreached(n int) int {\n\tif n > 0 {\n\t\treturn n\n\t}\n\treturn -n\n}\n",
    );
    await writeFile(
      join(root, "internal/api/handler.go"),
      "package api\n\nfunc Handle(n int) int {\n\tif n > 0 {\n\t\treturn n\n\t}\n\treturn -n\n}\n",
    );
    try {
      const inputs = { core_packages: ["./internal/core/..."], test_packages: ["./internal/core/...", "./internal/api/..."] };
      const generatedOnly = await provider.run("go-coverage", request({
        changes: await new NodeChangeSetReader(process).read(root),
        params: { core_min: 0, changed_min: 0 },
        inputs,
      }));
      expect(generatedOnly.summary).toContain("1 generated file(s) skipped");
      expect(generatedOnly.details).toContain("internal/api/api.gen.go: skipped, generated code");
      expect(generatedOnly.details.join("\n")).not.toContain("api.gen.go: uncovered");
      // The hand-written file has the same untested lines and still counts against the threshold.
      const handWritten = await provider.run("go-coverage", request({
        changes: await new NodeChangeSetReader(process).read(root),
        params: { core_min: 0, changed_min: 80 },
        inputs,
      }));
      expect(handWritten).toMatchObject({ status: "failed", summary: expect.stringContaining("other 0.0% (0/5)") });
      expect(handWritten.details).toContain("internal/api/handler.go: uncovered lines 3-7");
    } finally {
      await rm(join(root, "internal/api"), { recursive: true });
    }
  }, 180_000);

  it("reports a missing lint configuration or tool as unavailable, never as a pass", async () => {
    const lint = await provider.run("golangci-lint", request({ changes }));
    const mutation = await provider.run("go-mutation", request({ changes, inputs: { packages: ["./..."] } }));

    expect(lint.status).toBe("unavailable");
    expect(mutation.status).toBe("unavailable");
    expect(await runFullCheck(root, provider, "golangci-lint")).toMatchObject({ code: 4 });
    expect(await runFullCheck(root, provider, "go-mutation")).toMatchObject({ code: 4 });
    expect(await runFullCheck(root, provider, "go-fuzz")).toEqual({ skipped: "No fuzz case configured" });
  }, 120_000);

  function request(overrides: Partial<CheckRequest>): CheckRequest {
    return {
      repositoryRoot: root,
      unitRoot: ".",
      params: {},
      inputs: {},
      changes,
      ...overrides,
    };
  }

  async function git(...args: string[]): Promise<void> {
    await execute("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { cwd: root });
  }
});

/**
 * A service with an end-to-end suite behind a build tag and with dead code: legacy dead code at the
 * base, and a branch that breaks the tagged suite and adds an unreachable function.
 */
describe.skipIf(!hasGo)("tagged suites and dead code against a real module", () => {
  const process = new NodeProcessRunner();
  const provider = new GoCheckProvider(process);
  let root = "";
  let cleanup: () => Promise<void> = async () => undefined;
  let changes: ChangeSet;

  beforeAll(async () => {
    const created = await createTempRepository({
      "go.mod": "module example.com/svc\n\ngo 1.22\n",
      "cmd/svc/main.go": "package main\n\nimport \"example.com/svc/internal/handler\"\n\nfunc main() { handler.Handle() }\n",
      "internal/handler/handler.go": "package handler\n\n// Handle serves a request.\nfunc Handle() {}\n",
      "internal/handler/handler_test.go": "package handler\n\nimport \"testing\"\n\nfunc TestHandle(t *testing.T) { Handle() }\n",
      "internal/legacy/legacy.go": "package legacy\n\n// Old predates the branch and nothing calls it.\nfunc Old() {}\n",
      "e2e/e2e_test.go": "//go:build e2e\n\npackage e2e\n\nimport \"testing\"\n\nfunc TestService(t *testing.T) { t.Log(\"ok\") }\n",
    });
    cleanup = created.cleanup;
    root = await realpath(created.root);
    await git("init", "-q", "-b", "main");
    await git("add", "-A");
    await git("commit", "-qm", "legacy");
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "e2e/e2e_test.go"), "//go:build e2e\n\npackage e2e\n\nimport \"testing\"\n\nfunc TestService(t *testing.T) { t.Logf(\"%d\", \"not a number\") }\n");
    await appendFile(join(root, "internal/handler/handler.go"), "\n// Health is used only by its test.\nfunc Health() bool { return true }\n");
    await writeFile(join(root, "internal/handler/health_test.go"), "package handler\n\nimport \"testing\"\n\nfunc TestHealth(t *testing.T) { Health() }\n");
    changes = await new NodeChangeSetReader(process).read(root);
  }, 60_000);

  afterAll(async () => {
    await cleanup();
  });

  it("counts the coverage of a suite behind a build tag, and nothing of a tagged run that fails", async () => {
    const store = (env: string) =>
      `//go:build store\n\npackage handler\n\nimport (\n\t"os"\n\t"testing"\n)\n\nfunc TestStore(t *testing.T) {\n\tSave(2)\n\tif os.Getenv("${env}") == "" {\n\t\tt.Fatal("no database")\n\t}\n}\n`;
    const handler = await readFile(join(root, "internal/handler/handler.go"), "utf8");
    await appendFile(join(root, "internal/handler/handler.go"), "\n// Save is reached only by the store suite.\nfunc Save(n int) int {\n\tn++\n\treturn n * 2\n}\n");
    await writeFile(join(root, "internal/handler/store_test.go"), store("RG_TEST_STORE"));
    try {
      const changed = await new NodeChangeSetReader(process).read(root);
      const run = async (build_tags: string[]) => await provider.run("go-coverage", request({
        changes: changed,
        params: { core_min: 100, changed_min: 100 },
        inputs: { core_packages: ["./internal/core/..."], build_tags },
      }));

      const untagged = await run(["none"]);
      expect(untagged.status).toBe("failed");
      expect(untagged.details.join("\n")).toContain("internal/handler/handler.go: uncovered lines");

      const blocked = await run(["store"]);
      expect(blocked).toMatchObject({ status: "failed", summary: expect.stringContaining("with -tags=store") });
      expect(blocked.details.join("\n")).toContain("Tests with -tags=store failed or could not start");
      expect(blocked.details.join("\n")).toContain("no database");

      globalThis.process.env.RG_TEST_STORE = "1";
      try {
        expect(await run(["store"])).toMatchObject({ status: "passed", summary: expect.stringContaining("other 100.0%") });
      } finally {
        delete globalThis.process.env.RG_TEST_STORE;
      }
    } finally {
      await writeFile(join(root, "internal/handler/handler.go"), handler);
      await rm(join(root, "internal/handler/store_test.go"));
    }
  }, 240_000);

  it("measures a changed file that builds only with a tag, even when every untagged line is covered", async () => {
    await writeFile(join(root, "internal/handler/store.go"), "//go:build store\n\npackage handler\n\n// Load is built only with the store tag.\nfunc Load(n int) int {\n\tn++\n\treturn n\n}\n");
    await writeFile(join(root, "internal/handler/store_test.go"), "//go:build store\n\npackage handler\n\nimport \"testing\"\n\nfunc TestStore(t *testing.T) {}\n");
    try {
      const outcome = await provider.run("go-coverage", request({
        changes: await new NodeChangeSetReader(process).read(root),
        params: { core_min: 100, changed_min: 100 },
        inputs: { core_packages: ["./internal/core/..."], build_tags: ["store"] },
      }));
      expect(outcome).toMatchObject({ status: "failed", summary: expect.stringContaining("with -tags=store") });
      expect(outcome.details.join("\n")).toContain("internal/handler/store.go: uncovered lines");
    } finally {
      await rm(join(root, "internal/handler/store.go"));
      await rm(join(root, "internal/handler/store_test.go"));
    }
  }, 240_000);

  it("vets the suites behind a build tag, in the change and in the verify script", async () => {
    const vet = await provider.run("go-vet", request({ inputs: { build_tags: ["e2e"] } }));
    const untagged = await provider.run("go-vet", request({ inputs: { build_tags: ["none"] } }));

    expect(vet).toMatchObject({ status: "failed", summary: expect.stringContaining("-tags=e2e") });
    expect(vet.details.join("\n")).toContain("e2e_test.go");
    expect(untagged.status).toBe("passed");
    expect(await runFullCheck(root, provider, "go-vet", { inputs: { build_tags: ["e2e"] } }))
      .toMatchObject({ code: 1, output: expect.stringContaining("e2e_test.go") });
  }, 180_000);

  it("reports code no program reaches, only in changed files for a change and everywhere in the verify script", async () => {
    const outcome = await provider.run("go-deadcode", request({}));

    expect(outcome).toMatchObject({ status: "failed", summary: "1 unreachable function(s) in changed files" });
    expect(outcome.details[0]).toBe("internal/handler/handler.go:7:6: unreachable func: Health");
    const full = await runFullCheck(root, provider, "go-deadcode");
    expect(full).toMatchObject({ code: 1, output: expect.stringContaining("internal/legacy/legacy.go:4:6: unreachable func: Old") });
    expect(full).toMatchObject({ output: expect.stringContaining("unreachable func: Health") });
    expect(await runFullCheck(root, provider, "go-deadcode", { inputs: { dead_code_roots: ["disabled"] } }))
      .toEqual({ skipped: "Dead code detection is disabled" });
  }, 300_000);

  it("skips dead code detection in a module without a program", async () => {
    const outcome = await provider.run("go-deadcode", request({ inputs: { dead_code_roots: ["./internal/..."] } }));

    expect(outcome).toMatchObject({ status: "skipped", summary: expect.stringContaining("No main package") });
    expect(await runFullCheck(root, provider, "go-deadcode", { inputs: { dead_code_roots: ["./internal/..."] } }))
      .toMatchObject({ code: 0, output: expect.stringContaining("No main package") });
  }, 300_000);

  function request(overrides: Partial<CheckRequest>): CheckRequest {
    return { repositoryRoot: root, unitRoot: ".", params: {}, inputs: {}, changes, ...overrides };
  }

  async function git(...args: string[]): Promise<void> {
    await execute("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { cwd: root });
  }
});

/** End-to-end packages that pass, that skip every test for a missing environment, and that hold no test. */
describe.skipIf(!hasGo)("end-to-end suites against a real module", () => {
  const process = new NodeProcessRunner();
  const provider = new GoCheckProvider(process);
  let root = "";
  let cleanup: () => Promise<void> = async () => undefined;
  const changes: ChangeSet = { base: null, baseRef: null, files: new Map([["a/a.go", "all"]]), deleted: [], staged: false };

  beforeAll(async () => {
    const created = await createTempRepository({
      "go.mod": "module example.com/svc\n\ngo 1.22\n",
      "a/a.go": "package a\n",
      "a/a_test.go": "//go:build e2e\n\npackage a\n\nimport \"testing\"\n\nfunc TestCheckout(t *testing.T) {}\n",
      "b/b.go": "package b\n",
      "b/b_test.go": "//go:build e2e\n\npackage b\n\nimport \"testing\"\n\nfunc TestNeedsDatabase(t *testing.T) { t.Skip(\"no database\") }\n",
      "c/c.go": "package c\n",
      // Go reports the parent as passed when every subtest skips.
      "d/d.go": "package d\n",
      "d/d_test.go": "//go:build e2e\n\npackage d\n\nimport \"testing\"\n\nfunc TestTable(t *testing.T) {\n\tt.Run(\"one\", func(t *testing.T) { t.Skip(\"no database\") })\n}\n",
      // A suite whose TestMain skips it for a missing environment.
      "e/e.go": "package e\n",
      "e/e_test.go": "//go:build e2e\n\npackage e\n\nimport (\n\t\"os\"\n\t\"testing\"\n)\n\nfunc TestMain(m *testing.M) { os.Exit(0) }\n\nfunc TestFlow(t *testing.T) {}\n",
      // A skipped test whose log looks like a pass.
      "f/f.go": "package f\n",
      "f/f_test.go": "//go:build e2e\n\npackage f\n\nimport \"testing\"\n\nfunc TestLogs(t *testing.T) {\n\tt.Log(\"--- PASS: TestNothing\")\n\tt.Skip(\"no database\")\n}\n",
      // An untagged unit test beside a suite that skipped is not an end-to-end pass.
      "g/g.go": "package g\n",
      "g/helper_test.go": "package g\n\nimport \"testing\"\n\nfunc TestHelper(t *testing.T) {}\n",
      "g/flow_test.go": "//go:build e2e\n\npackage g\n\nimport \"testing\"\n\nfunc TestFlow(t *testing.T) { t.Skip(\"no database\") }\n",
      // A unit test of the same name in another package is not an end-to-end pass either.
      "h/h.go": "package h\n",
      "h/h_test.go": "package h\n\nimport \"testing\"\n\nfunc TestFlow(t *testing.T) {}\n",
      // Nor is one in a package whose own suite declares another test.
      "i/i.go": "package i\n",
      "i/unit_test.go": "package i\n\nimport \"testing\"\n\nfunc TestFlow(t *testing.T) {}\n",
      "i/flow_test.go": "//go:build e2e\n\npackage i\n\nimport \"testing\"\n\nfunc TestOther(t *testing.T) { t.Skip(\"no database\") }\n",
    });
    cleanup = created.cleanup;
    root = await realpath(created.root);
  }, 60_000);

  afterAll(async () => {
    await cleanup();
  });

  it("passes only when an end-to-end test passed, and lists the skipped ones", async () => {
    const both = await provider.run("go-e2e", request({ packages: ["./a", "./b"] }));
    const skippedOnly = await provider.run("go-e2e", request({ packages: ["./b"] }));
    const none = await provider.run("go-e2e", request({ packages: ["./c"] }));

    expect(both).toMatchObject({ status: "passed", summary: expect.stringContaining("1 test(s), 1 skipped") });
    expect(both.details).toEqual(["example.com/svc/b TestNeedsDatabase: skipped: no database"]);
    expect(skippedOnly).toMatchObject({ status: "unavailable", summary: "Every end-to-end test in ./b was skipped" });
    expect(none).toMatchObject({ status: "failed", summary: "No end-to-end test ran in ./c" });
    expect(await provider.run("go-e2e", request({ packages: ["./d"] }))).toMatchObject({
      status: "unavailable", details: ["example.com/svc/d TestTable/one: skipped: no database"],
    });
    expect(await provider.run("go-e2e", request({ packages: ["./e"] }))).toMatchObject({ status: "unavailable", summary: "No end-to-end test ran in ./e" });
    expect(await provider.run("go-e2e", request({ packages: ["./f"] }))).toMatchObject({ status: "unavailable" });
    expect(await provider.run("go-e2e", request({ packages: ["./g"] }))).toMatchObject({ status: "unavailable", summary: "Every end-to-end test in ./g was skipped" });
    expect(await provider.run("go-e2e", request({ packages: ["./g", "./h"] }))).toMatchObject({ status: "unavailable" });
    expect(await provider.run("go-e2e", request({ packages: ["./g", "./i"] }))).toMatchObject({ status: "unavailable" });
  }, 120_000);

  it("judges the same way in the verify script", async () => {
    const run = (packages: string[]) => runFullCheck(root, provider, "go-e2e", { inputs: { packages } });

    expect(await run(["./a", "./b"])).toMatchObject({ code: 0 });
    expect(await run(["./b"])).toMatchObject({ code: 4, output: expect.stringContaining("every test was skipped") });
    expect(await run(["./c"])).toMatchObject({ code: 1, output: expect.stringContaining("no end-to-end test ran") });
    expect(await run(["./g"])).toMatchObject({ code: 4, output: expect.stringContaining("every test was skipped") });
    expect(await run(["./g", "./h"])).toMatchObject({ code: 4 });
    expect(await run(["./g", "./i"])).toMatchObject({ code: 4 });
    for (const packages of [["./d"], ["./e"], ["./f"]]) {
      expect(await run(packages)).toMatchObject({ code: 4, output: expect.stringContaining("no end-to-end test passed") });
    }
  }, 120_000);

  function request(inputs: Readonly<Record<string, readonly string[]>>): CheckRequest {
    return { repositoryRoot: root, unitRoot: ".", params: {}, inputs, changes };
  }
});
