import { execFile, execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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

  it("finds changed Go packages through a directory link or Windows junction", { tags: ["portable"], timeout: 120_000 }, async () => {
    const links = await createTempRepository({});
    const alias = join(links.root, "linked project");
    try {
      await symlink(root, alias, "junction");
      const test = await provider.run("go-test", request({ repositoryRoot: alias }));
      expect(test).toMatchObject({ status: "passed", summary: expect.stringContaining("./internal/core/order") });
    } finally {
      await links.cleanup();
    }
  });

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

  it("reports an unsupported branch floor in both Go modes", async () => {
    const inputs = { branch_min: ["80"] };
    await expect(provider.run("go-coverage", request({ inputs }))).resolves.toMatchObject({ status: "unavailable" });
    await expect(runFullCheck(root, provider, "go-coverage", { inputs })).resolves.toMatchObject({
      code: 4, output: expect.stringContaining("branch_min"),
    });
  });

  it("measures core and other coverage and keeps the profile when asked", async () => {
    const profile = join(root, "..", "coverage.out");
    const coverage = await runFullCheck(root, provider, "go-coverage", {
      inputs: { core_min: ["100"], other_min: ["50"], core_packages: ["./internal/core/..."], test_packages: ["./internal/core/..."] },
    }, { COVERAGE_PROFILE: profile });

    expect(coverage).toMatchObject({ code: 1, output: expect.stringContaining("Coverage: core 57.1% (4/7)") });
    expect(coverage).toMatchObject({ output: expect.stringContaining("core statements are below the required 100%") });
    expect(execFileSync("head", ["-1", profile], { encoding: "utf8" })).toBe("mode: set\n");
    await rm(profile);
  }, 120_000);

  it("requires full coverage evidence for implementations outside the test graph", async () => {
    const inputs = { core_min: ["0"], other_min: ["0"], test_packages: ["./internal/core/..."] };
    await expect(runFullCheck(root, provider, "go-coverage", { inputs })).resolves.toMatchObject({
      code: 1, output: expect.stringContaining("internal/legacy/legacy.go: not in the coverage profile"),
    });
    await writeFile(join(root, "internal/core/order/types.go"), "package order\ntype Amount int\n");
    try {
      await expect(runFullCheck(root, provider, "go-coverage", {
        inputs: { ...inputs, overall_cover_packages: ["./internal/core/..."] },
      })).resolves.toMatchObject({ code: 0 });
    } finally {
      await rm(join(root, "internal/core/order/types.go"));
    }
  }, 120_000);

  it.each(["relative", "module-qualified"])("requires changed Go implementations in the profile with %s patterns", { tags: ["portable"], timeout: 120_000 }, async scope => {
    const file = "internal/core/bar/bar.go";
    const unit = await createTempRepository({
      "go.mod": "module example.org/svc\n\ngo 1.24\n",
      "internal/core/foo/foo.go": "package foo\nfunc Value() int { return 1 }\n",
      "internal/core/foo/foo_test.go": 'package foo\nimport "testing"\nfunc TestValue(t *testing.T) { if Value() != 1 { t.Fatal("value") } }\n',
      [file]: "package bar\nfunc Value() int { return 2 }\n",
      "internal/core/types/types.go": "package types\n// A comment mentioning GoCover.Count[0] adds no statements.\ntype OrderID int\n",
      "internal/core/foo/inactive.go": "//go:build ignore\n\npackage foo\nfunc Inactive() int { return 0 }\n",
    });
    const inputs = scope === "relative"
      ? { core_packages: ["./internal/core/..."], test_packages: ["./internal/core/foo"] }
      : {
          core_packages: ["example.org/svc/internal/core/..."],
          core_cover_packages: ["example.org/svc/internal/core/bar"],
          overall_cover_packages: ["example.org/svc/internal/..."],
          test_packages: ["./internal/core/foo"],
        };
    const files = new Map<string, "all">([
      [file, "all"], ["internal/core/types/types.go", "all"], ["internal/core/foo/inactive.go", "all"],
    ]);
    const run = (build_tags: string[] = []) => provider.run("go-coverage", request({
      repositoryRoot: unit.root, inputs: { ...inputs, build_tags }, changes: { ...changes, files },
    }));
    try {
      const missing = await run();
      expect(missing.status).toBe("failed");
      expect(missing.details.join("\n")).toContain(file + ": not in the coverage profile");
      await expect(runFullCheck(unit.root, provider, "go-coverage", { inputs })).resolves.toMatchObject({
        code: 1, output: expect.stringContaining(file + ": not in the coverage profile"),
      });

      const test = 'package foo\nimport ("testing"; "example.org/svc/internal/core/bar")\nfunc TestBar(t *testing.T) { if bar.Value() != 2 { t.Fatal("bar") } }\n';
      const path = join(unit.root, "internal/core/foo/bar_test.go");
      await writeFile(path, "//go:build store\n\n" + test);
      await expect(run(["store"])).resolves.toMatchObject({ status: "passed", summary: expect.stringContaining("with -tags=store") });

      await writeFile(path, test);
      await writeFile(join(unit.root, "internal/core/foo/extra_test.go"),
        '//go:build store\n\npackage foo\nimport "testing"\nfunc TestExtra(t *testing.T) { t.Fatal("unnecessary suite") }\n');
      const complete = await run(["store"]);
      expect(complete).toMatchObject({ status: "passed", summary: "Changed-line coverage: core 100.0% (1/1), other n/a" });
      await expect(runFullCheck(unit.root, provider, "go-coverage", { inputs })).resolves.toMatchObject({
        code: 0, output: expect.stringContaining("core 100.0% (2/2)"),
      });
    } finally {
      await unit.cleanup();
    }
  });

  it("distinguishes import declarations from import text in raw strings", { tags: ["portable"], timeout: 120_000 }, async () => {
    const file = "internal/core/example.go";
    const unit = await createTempRepository({
      "go.mod": "module example.org/shop\n\ngo 1.24\n",
      [file]: 'package core\nconst Example = `import "net/http"`\n',
    });
    const inputs = { core_packages: ["./internal/core/..."], core_denied_stdlib: ["net/http"] };
    const run = () => provider.run("go-imports", request({
      repositoryRoot: unit.root, inputs, changes: { ...changes, files: new Map([[file, "all"]]) },
    }));
    try {
      await expect.soft(run()).resolves.toMatchObject({ status: "passed" });
      await expect(runFullCheck(unit.root, provider, "go-imports", { inputs })).resolves.toMatchObject({ code: 0 });
      await writeFile(join(unit.root, file), 'package core\nimport "net/http"\nconst Method = http.MethodGet\n');
      await expect(run()).resolves.toMatchObject({ status: "failed", details: [file + ": core imports net/http"] });
      await expect(runFullCheck(unit.root, provider, "go-imports", { inputs })).resolves.toMatchObject({
        code: 1, output: expect.stringContaining("core imports net/http"),
      });
    } finally {
      await unit.cleanup();
    }
  });

  it("requires missing coverage for packages matched by an interior Go wildcard", { tags: ["portable"], timeout: 120_000 }, async () => {
    const file = "internal/store/core/item/item.go";
    const pattern = "example.org/shop/internal/.../core/...";
    const unit = await createTempRepository({
      "go.mod": "module example.org/shop\n\ngo 1.24\n",
      [file]: "package item\nfunc Price() int { return 10 }\n",
      "api/api_test.go": 'package api\nimport "testing"\nfunc TestAPI(t *testing.T) {}\n',
    });
    const inputs = {
      core_packages: [pattern], core_cover_packages: [pattern], overall_cover_packages: [pattern],
      test_packages: ["./api"], core_min: ["0"], other_min: ["0"],
    };
    try {
      const listed = await execute("go", ["list", pattern], { cwd: unit.root });
      expect(listed.stdout.trim()).toBe("example.org/shop/internal/store/core/item");
      const result = await provider.run("go-coverage", request({
        repositoryRoot: unit.root, inputs, changes: { ...changes, files: new Map([[file, "all"]]) },
      }));
      expect.soft(result.status).toBe("failed");
      expect.soft(result.details.join("\n")).toContain(file + ": not in the coverage profile");
      await expect(runFullCheck(unit.root, provider, "go-coverage", { inputs })).resolves.toMatchObject({
        code: 1, output: expect.stringContaining(file + ": not in the coverage profile"),
      });
      await writeFile(join(unit.root, "api/api_test.go"),
        'package api\nimport ("testing"; "example.org/shop/internal/store/core/item")\nfunc TestAPI(t *testing.T) { if item.Price() != 10 { t.Fail() } }\n');
      const strict = { ...inputs, core_min: ["100"] };
      await expect(runFullCheck(unit.root, provider, "go-coverage", { inputs: strict })).resolves.toMatchObject({
        code: 0, output: expect.stringContaining("core 100.0% (1/1)"),
      });
      await expect(provider.run("go-coverage", request({
        repositoryRoot: unit.root, inputs: strict, changes: { ...changes, files: new Map([[file, "all"]]) },
      }))).resolves.toMatchObject({ status: "passed", summary: expect.stringContaining("core 100.0% (1/1)") });
    } finally {
      await unit.cleanup();
    }
  });

  it("retries a shared consumer after an earlier tagged suite failed", { tags: ["portable"], timeout: 120_000 }, async () => {
    const file = "internal/core/price.go";
    const unit = await createTempRepository({
      "go.mod": "module example.org/shop\n\ngo 1.24\n",
      [file]: "package core\nfunc Price() int { return 10 }\n",
      "api/price_test.go": '//go:build first || second\n\npackage api\nimport ("testing"; "example.org/shop/internal/core")\nfunc TestPrice(t *testing.T) { if core.Price() != 10 { t.Fail() } }\n',
      "store/store_test.go": '//go:build first\n\npackage store\nimport ("testing"; "example.org/shop/internal/core")\nfunc TestStore(t *testing.T) { t.Fatal(core.Price()) }\n',
    });
    try {
      const result = await provider.run("go-coverage", request({
        repositoryRoot: unit.root, inputs: { build_tags: ["first", "second"] },
        changes: { ...changes, files: new Map([[file, "all"]]) },
      }));
      expect(result.details.join("\n")).toContain("Tests with -tags=first failed");
      expect(result).toMatchObject({ status: "passed", summary: expect.stringContaining("-tags=second") });
    } finally {
      await unit.cleanup();
    }
  });

  it.skipIf(!hasGo || execFileSync("go", ["env", "CGO_ENABLED"], { encoding: "utf8" }).trim() !== "1")(
    "recognizes tagged cgo flags that change behavior without changing source files", async () => {
      const file = "internal/core/price.go";
      const unit = await createTempRepository({
        "go.mod": "module example.org/shop\n\ngo 1.24\n",
        [file]: `package core
/*
#cgo sale CFLAGS: -DSALE=1
#ifndef SALE
#define SALE 0
#endif
*/
import "C"
func Price() int {
  if C.SALE == 1 {
    return 8
  }
  return 10
}
`,
        "internal/core/price_test.go": 'package core\nimport "testing"\nfunc TestPrice(t *testing.T) { if Price() <= 0 { t.Fail() } }\n',
      });
      try {
        const result = await provider.run("go-coverage", request({
          repositoryRoot: unit.root, inputs: { build_tags: ["sale"] },
          changes: { ...changes, files: new Map([[file, "all"]]) },
        }));
        expect(result).toMatchObject({ status: "passed", summary: expect.stringContaining("-tags=sale") });
      } finally {
        await unit.cleanup();
      }
    }, 120_000,
  );

  it("uses shared tests when a build tag selects the changed implementation", { tags: ["portable"], timeout: 120_000 }, async () => {
    const file = "internal/core/store.go";
    const unit = await createTempRepository({
      "go.mod": "module example.org/shop\n\ngo 1.24\n",
      "internal/core/default.go": "//go:build !store\n\npackage core\nfunc Price() int { return 10 }\n",
      [file]: "//go:build store\n\npackage core\nfunc Price() int { return 10 }\n",
      "api/price_test.go": 'package api\nimport ("testing"; "example.org/shop/internal/core")\nfunc TestPrice(t *testing.T) { if core.Price() != 10 { t.Fatal("wrong price") } }\n',
      "legacy/old_test.go": 'package legacy\nimport "testing"\nfunc TestOld(t *testing.T) { t.Fatal("unrelated") }\n',
    });
    const run = () => provider.run("go-coverage", request({
      repositoryRoot: unit.root, inputs: { core_packages: ["./internal/core/..."], build_tags: ["store"] },
      changes: { ...changes, files: new Map([[file, "all"]]) },
    }));
    try {
      await expect.soft(run()).resolves.toMatchObject({
        status: "passed", summary: "Changed-line coverage: core 100.0% (1/1), other n/a; with -tags=store",
      });
      await writeFile(join(unit.root, file), "//go:build store\n\npackage core\nfunc Price() int { return 0 }\n");
      const broken = await run();
      expect(broken.status).toBe("failed");
      expect(broken.details.join("\n")).toContain("wrong price");
    } finally {
      await unit.cleanup();
    }
  });

  it("does not rerun a suite for tags that leave its inputs unchanged", { tags: ["portable"], timeout: 120_000 }, async () => {
    const file = "internal/core/price.go";
    const unit = await createTempRepository({
      "go.mod": "module example.org/shop\n\ngo 1.24\n",
      [file]: "package core\nfunc Price() int { return 10 }\nfunc Discount() int { return 2 }\n",
      "internal/core/price_test.go": `package core
import ("os"; "testing")
func TestPrice(t *testing.T) {
  if Price() != 10 { t.Fail() }
  f, err := os.OpenFile("ran", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
  if err != nil { t.Fatal("duplicate suite", err) }
  f.Close()
}
`,
    });
    try {
      const result = await provider.run("go-coverage", request({
        repositoryRoot: unit.root, inputs: { build_tags: ["store", "integration"] },
        changes: { ...changes, files: new Map([[file, "all"]]) },
      }));
      expect(result.status).toBe("failed");
      expect(result.details).toContain(file + ": uncovered lines 3");
      expect(result.summary).not.toContain("-tags=");
      expect(result.details.join("\n")).not.toContain("duplicate suite");
    } finally {
      await unit.cleanup();
    }
  });

  it("counts uncovered statements in Go source paths containing spaces", async () => {
    const path = "internal/core/service helper.go";
    const unit = await createTempRepository({
      "go.mod": "module example.org/store\n\ngo 1.24\n",
      [path]: "package core\nfunc Delivery() int { return 5 }\n",
      "internal/core/service.go": "package core\nfunc Price() int { return 10 }\n",
      "internal/core/service_test.go": 'package core\nimport "testing"\nfunc TestPrice(t *testing.T) { if Price() != 10 { t.Fatal("price") } }\n',
    });
    try {
      const inputs = { core_packages: ["./internal/core/..."], core_min: ["100"] };
      await expect(runFullCheck(unit.root, provider, "go-coverage", { inputs })).resolves.toMatchObject({
        code: 1, output: expect.stringContaining("core 50.0% (1/2)"),
      });
      await writeFile(join(unit.root, "internal/core/delivery_test.go"),
        'package core\nimport "testing"\nfunc TestDelivery(t *testing.T) { if Delivery() != 5 { t.Fatal("delivery") } }\n');
      await expect(runFullCheck(unit.root, provider, "go-coverage", { inputs })).resolves.toMatchObject({
        code: 0, output: expect.stringContaining("core 100.0% (2/2)"),
      });
    } finally {
      await unit.cleanup();
    }
  }, 60_000);

  it("classifies bare and cleaned core scopes consistently before enforcing their floor", { tags: ["portable"], timeout: 120_000 }, async () => {
    const file = "internal/core/order/order.go";
    for (const pattern of ["internal/core/...", "./internal/core/order/."]) {
      const inputs = { core_packages: [pattern], test_packages: ["./internal/core/order/."], core_min: ["100"], other_min: ["0"] };
      expect(await provider.run("go-coverage", request({ inputs, changes: { ...changes, files: new Map([[file, "all"]]) } })))
        .toMatchObject({ status: "failed", summary: expect.stringContaining("other n/a") });
      expect(await runFullCheck(root, provider, "go-coverage", { inputs }))
        .toMatchObject({ code: 1, output: expect.stringContaining("core statements are below") });
    }
  });

  it("requires measurable statements in each configured core scope unless its floor is zero", async () => {
    const unit = await createTempRepository({
      "go.mod": "module example.org/store\n\ngo 1.24\n",
      "internal/core/types.go": "package core\ntype Order string\n",
    });
    const core = "./internal/core/...";
    const coverage = (packages: string[], coreMin = "100", otherMin = "80") =>
      runFullCheck(unit.root, provider, "go-coverage", {
        inputs: { core_packages: packages, core_min: [coreMin], other_min: [otherMin] },
      });
    try {
      await expect(coverage([core])).resolves.toMatchObject({
        code: 1, output: expect.stringContaining("No measurable statements"),
      });
      await expect(coverage([core], "0", "0")).resolves.toMatchObject({ code: 0 });
      await mkdir(join(unit.root, "internal/api"));
      await writeFile(join(unit.root, "internal/api/price.go"), "package api\nfunc Price() int { return 10 }\n");
      await writeFile(join(unit.root, "internal/api/price_test.go"),
        'package api\nimport "testing"\nfunc TestPrice(t *testing.T) { if Price() != 10 { t.Fatal("price") } }\n');
      await expect(coverage(["./internal/api/...", core])).resolves.toMatchObject({
        code: 1, output: expect.stringContaining("No measurable statements for core_packages ./internal/core/..."),
      });
      await expect(coverage([core], "0")).resolves.toMatchObject({ code: 0 });
      await expect(coverage(["./internal/...", "./internal/api/..."])).resolves.toMatchObject({
        code: 0, output: expect.stringContaining("core 100.0% (1/1)"),
      });
    } finally {
      await unit.cleanup();
    }
  }, 120_000);

  it("uses each go.work module's identity for coverage and imports while building with the workspace", async () => {
    const workspace = await createTempRepository({
      "go.work": "go 1.24\n\nuse (\n\t./store\n\t./fixture\n)\n",
      "fixture/go.mod": "module example.org/fixture\n\ngo 1.24\n",
      "fixture/price.go": "package fixture\nconst Price = 10\n",
      "store/go.mod": "module example.org/store\n\ngo 1.24\n",
      "store/internal/core/price.go": "package core\nfunc Price() int { return 10 }\n",
      "store/internal/core/price_test.go": 'package core\nimport ("testing"; "example.org/fixture")\nfunc TestPrice(t *testing.T) { if Price() != fixture.Price { t.Fail() } }\n',
    });
    const store = join(workspace.root, "store");
    const inputs = { core_packages: ["./internal/core/..."] };
    try {
      await expect(runFullCheck(store, provider, "go-coverage", { inputs })).resolves.toMatchObject({
        code: 0, output: expect.stringContaining("core 100.0% (1/1)"),
      });
      await expect(runFullCheck(store, provider, "go-imports", { inputs })).resolves.toMatchObject({ code: 0 });
    } finally {
      await workspace.cleanup();
    }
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

  it("lints with the configuration and tool pins of a shared policy when the module has none", async () => {
    const shared = await mkdtemp(join(tmpdir(), "railguard shared-"));
    try {
      await mkdir(join(shared, "stub"));
      await writeFile(join(shared, "stub/go.mod"), "module example.com/golangci-lint\n\ngo 1.24\n");
      await writeFile(join(shared, "stub/main.go"),
        "package main\n\nimport (\n\t\"fmt\"\n\t\"os\"\n)\n\nfunc main() {\n\tfmt.Println(os.Args)\n\tos.Exit(1)\n}\n");
      await writeFile(join(shared, "go.mod"), [
        "module tools", "", "go 1.24", "", "tool example.com/golangci-lint", "",
        "require example.com/golangci-lint v0.0.0", "", `replace example.com/golangci-lint => ${JSON.stringify(join(shared, "stub"))}`, "",
      ].join("\n"));
      expect((await provider.run("golangci-lint", request({ changes, sharedConfiguration: shared }))).status).toBe("unavailable");
      const config = join(shared, ".golangci.yml");
      await writeFile(config, "version: '2'\n");
      const lint = await provider.run("golangci-lint", request({ changes, sharedConfiguration: shared }));
      expect(lint).toMatchObject({ status: "failed" });
      expect(lint.details.join("\n")).toContain(`--allow-serial-runners --config ${config}`);
      const full = await runFullCheck(root, provider, "golangci-lint", { sharedConfiguration: shared });
      expect(full).toMatchObject({ code: 1, output: expect.stringContaining(`--allow-serial-runners --config ${config}`) });
    } finally {
      await rm(shared, { recursive: true, force: true });
    }
  }, 120_000);

  it("blames a change for what it makes the linter say on a line it did not touch, and only for that", { timeout: 180_000 }, async () => {
    const branches = (name: string, count: number) =>
      `// ${name} branches.\nfunc ${name}(a int) int {\n${Array.from({ length: count }, (_, i) => `\tif a == ${i} {\n\t\treturn ${i}\n\t}\n`).join("")}\treturn 9\n}\n`;
    const source = (old: number, grown: number, after = "") => `package svc\n\n${branches("Old", old)}\n${branches("Grown", grown)}${after}`;
    // Like cyclop, it reports a function with more than five branches where the function starts.
    const linter = await createTempRepository({
      "go.mod": "module example.com/golangci-lint\n\ngo 1.24\n",
      "main.go": `package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

type pos struct {
	Filename     string
	Line, Column int
}
type issue struct {
	FromLinter, Text string
	Pos              pos
}

func main() {
	report, issues := "", []issue{}
	for _, arg := range os.Args[1:] {
		if value, ok := strings.CutPrefix(arg, "--output.json.path="); ok {
			report = value
		}
	}
	dir, _ := os.Getwd()
	files, _ := filepath.Glob(filepath.Join(dir, "*.go"))
	for _, file := range files {
		content, _ := os.ReadFile(file)
		start, name, count := 0, "", 0
		for i, line := range strings.Split(string(content), "\\n") {
			if strings.HasPrefix(line, "func ") {
				start, name, count = i+1, line[5:strings.Index(line, "(")], 0
			}
			if strings.HasPrefix(line, "\\tif ") {
				count++
			}
			if line == "}" && count > 5 {
				issues = append(issues, issue{"cyclop", fmt.Sprintf("complexity of %s is %d, max is 5", name, count), pos{file, start, 1}})
			}
			if strings.Contains(line, "undefined") {
				issues = append(issues, issue{"typecheck", line, pos{file, i + 1, 1}})
			}
		}
	}
	out, _ := json.Marshal(map[string]any{"Issues": issues})
	if err := os.WriteFile(report, out, 0o600); err != nil {
		panic(err)
	}
}
`,
    });
    const module = await createTempRepository({
      "go.mod": "module example.com/svc\n\ngo 1.24\n",
      "svc.go": source(7, 5),
      ".golangci.yml": "version: '2'\n",
      "tools/go.mod": [
        "module tools", "", "go 1.24", "", "tool example.com/golangci-lint", "",
        "require example.com/golangci-lint v0.0.0", "", `replace example.com/golangci-lint => ${JSON.stringify(await realpath(linter.root))}`, "",
      ].join("\n"),
    });
    try {
      const top = await realpath(module.root);
      const inModule = async (...args: string[]) => { await execute("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { cwd: top }); };
      await inModule("init", "-q", "-b", "main");
      await inModule("add", "-A");
      await inModule("commit", "-qm", "base");
      const lint = async (content: string) => {
        await writeFile(join(top, "svc.go"), content);
        return await provider.run("golangci-lint", request({
          repositoryRoot: top, inputs: { tool_modfile: ["tools/go.mod"] }, changes: await new NodeChangeSetReader(process).read(top),
        }));
      };

      // The added branch is inside Grown. The finding is on its first line, which did not change.
      expect(await lint(source(7, 6))).toMatchObject({ status: "failed", details: ["svc.go:30:1: complexity of Grown is 6, max is 5 (cyclop)"] });
      // Old was already too complex, even if it grows.
      expect(await lint(source(7, 5, "\n// Note.\n"))).toEqual({ status: "passed", summary: "golangci-lint found no new issue", details: [] });
      expect((await lint(source(8, 5))).status).toBe("passed");
      expect(await lint(source(7, 5, "\nvar undefined int\n"))).toMatchObject({ status: "failed", details: [expect.stringContaining("(typecheck)")] });

      // A base that does not compile on its own says nothing about what is old.
      await writeFile(join(top, "generated.go"), "package svc\n\nvar undefined int\n");
      await inModule("add", "generated.go");
      await inModule("commit", "-qm", "broken base");
      await rm(join(top, "generated.go"));
      expect(await lint(source(7, 6))).toMatchObject({ status: "passed", summary: expect.stringContaining("2 on other lines of the changed packages could not be compared") });
    } finally {
      await module.cleanup();
      await linter.cleanup();
    }
  });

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

  it("vets active tagged tests even when only their implementation changed", { tags: ["portable"], timeout: 120_000 }, async () => {
    const unit = await createTempRepository({
      "go.mod": "module example.org/shop\n\ngo 1.24\n",
      "price.go": "package shop\nfunc Price() int { return 10 }\n",
      "service_test.go": '//go:build e2e\n\npackage shop\nimport "testing"\nfunc TestPrice(t *testing.T) { Price(10) }\n',
    });
    const run = (build_tags: string[]) => provider.run("go-vet", request({
      repositoryRoot: unit.root, inputs: { build_tags },
      changes: { ...changes, files: new Map([["price.go", "all"]]) },
    }));
    try {
      expect((await run(["none"])).status).toBe("passed");
      expect((await run(["store"])).status).toBe("passed");
      expect(await run(["e2e"])).toMatchObject({ status: "failed", summary: expect.stringContaining("-tags=e2e") });
      await rm(join(unit.root, "service_test.go"));
      await writeFile(join(unit.root, "base.go"), "//go:build !e2e\n\npackage shop\nconst Amount = 10\n");
      await writeFile(join(unit.root, "price.go"), "package shop\nfunc Price() int { return Amount }\n");
      expect((await run(["none"])).status).toBe("passed");
      expect(await run(["e2e"])).toMatchObject({ status: "failed", summary: expect.stringContaining("-tags=e2e") });
    } finally {
      await unit.cleanup();
    }
  });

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
      "wildcard/unit/other_test.go": 'package unit\nimport "testing"\nfunc TestUnit(t *testing.T) { t.Fatal("ordinary") }\n',
      "wildcard/only/flow_test.go": '//go:build e2e\n\npackage only\nimport "testing"\nfunc TestService(t *testing.T) {}\nfunc TestOther(t *testing.T) { t.Skip("optional") }\n',
      "race/unit_test.go": '//go:build race\n\npackage race\nimport "testing"\nfunc TestUnit(t *testing.T) {}\n',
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
      "unicode/flow_test.go": '//go:build e2e\n\npackage flow_test\n\nimport "testing"\n\nfunc TestCheckout(t *testing.T) {}\nfunc TestPañal(t *testing.T) { t.Fatal("broken checkout") }\n',
      // The selected build contains the stub and a skipped E2E. The real integration test is inactive.
      "inactive/real_test.go": '//go:build e2e && integration\n\npackage inactive\n\nimport "testing"\n\nfunc TestOrder(t *testing.T) {}\n',
      "inactive/stub_test.go": '//go:build !integration\n\npackage inactive\n\nimport "testing"\n\nfunc TestOrder(t *testing.T) {}\n',
      "inactive/flow_test.go": '//go:build e2e && !integration\n\npackage inactive\n\nimport "testing"\n\nfunc TestFlow(t *testing.T) { t.Skip("no service") }\n',
      "negated/helper_test.go": '//go:build !e2e || !integration\n\npackage negated\n\nimport "testing"\n\nfunc TestUnit(t *testing.T) {}\n',
      "same/other_test.go": '//go:build e2e\n\npackage same\n\nimport "testing"\n\nfunc TestCheckout(t *testing.T) { t.Run("sub", func(t *testing.T) { t.Skip("no service") }) }\n',
      "masked/flow_test.go": '//go:build e2e\n\npackage masked\n\nimport ("os"; "testing")\n\nfunc TestMain(m *testing.M) { m.Run(); os.Exit(0) }\nfunc TestCheckout(t *testing.T) {}\nfunc TestPayment(t *testing.T) { t.Fatal("payment failed") }\n',
      "maincase/flow_test.go": '//go:build e2e\n\npackage maincase\n\nimport "testing"\n\nfunc TestVersion(t *testing.T) {}\nfunc TestMain(t *testing.T) { t.Fatal("bad refund") }\n',
      "entry/entry_test.go": 'package entry\n\nimport test "testing"\n\nfunc TestMain(m *test.M) { m.Run() }\n',
      "entry/flow_test.go": '//go:build e2e\n\npackage entry_test\n\nimport . "testing"\n\nfunc TestMain(t *T) {}\n',
      // Go links both packages into one test binary and emits the same name for both tests.
      "collision/unit_test.go": 'package collision\n\nimport "testing"\n\nfunc TestCheckout(t *testing.T) {}\n',
      "collision/flow_test.go": '//go:build e2e\n\npackage collision_test\n\nimport "testing"\n\nfunc TestCheckout(t *testing.T) { t.Skip("no service") }\n',
    });
    cleanup = created.cleanup;
    root = await realpath(created.root);
  }, 60_000);

  afterAll(async () => {
    await cleanup();
  });

  it.each([
    { packages: ["./wildcard/..."], status: "passed", code: 0, evidence: "optional" },
    { packages: ["./unicode"], status: "failed", code: 1, evidence: "broken checkout" },
    { packages: ["./masked"], status: "failed", code: 1, evidence: "payment failed" },
    { packages: ["./maincase"], status: "failed", code: 1, evidence: "bad refund" },
    { packages: ["./collision"], status: "failed", code: 1, evidence: "Rename TestCheckout" },
    { packages: ["./inactive"], status: "unavailable", code: 4, evidence: "no service" },
    { packages: ["./negated"], status: "failed", code: 1, evidence: "deselect go-e2e" },
    { packages: ["./a", "./same"], status: "passed", code: 0, evidence: "no service" },
  ])("counts only active E2E leaves per package for $packages locally and in CI", { tags: ["portable"], timeout: 120_000 }, async ({ packages, status, code, evidence }) => {
    const local = await provider.run("go-e2e", request({ packages }));
    const ci = await runFullCheck(root, provider, "go-e2e", { inputs: { packages } });
    expect(local).toMatchObject({ status });
    expect(local.details.join("\n")).toContain(evidence);
    expect(ci).toMatchObject({ code, output: expect.stringContaining(evidence) });
  });

  it.skipIf(!hasGo || execFileSync("go", ["env", "CGO_ENABLED"], { encoding: "utf8" }).trim() !== "1")(
    "never counts a unit test selected by the race detector as E2E", { timeout: 120_000 }, async () => {
      const packages = ["./race"];
      const env = { GOFLAGS: "-race" };
      const runner = new GoCheckProvider({
        run: (command, args, options) => process.run(command, args, { ...options, env: { ...options.env, ...env } }),
      });
      const local = await runner.run("go-e2e", request({ packages }));
      const ci = await runFullCheck(root, provider, "go-e2e", { inputs: { packages } }, env);
      expect.soft(local).toMatchObject({ status: "failed", details: [expect.stringContaining("deselect go-e2e")] });
      expect(ci).toMatchObject({ code: 1, output: expect.stringContaining("deselect go-e2e") });
    },
  );

  it("runs TestMain(*T) alongside the other package's TestMain(*M) entry point", { tags: ["portable"], timeout: 120_000 }, async () => {
    const packages = ["./entry"];
    await expect(provider.run("go-e2e", request({ packages }))).resolves.toMatchObject({
      status: "passed", summary: "End-to-end suites passed for ./entry: 1 test(s)",
    });
    await expect(runFullCheck(root, provider, "go-e2e", { inputs: { packages } })).resolves.toMatchObject({
      code: 0, output: expect.stringContaining("End-to-end suites passed for ./entry: 1 test(s)"),
    });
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
    expect(await run(["./b"])).toMatchObject({ code: 4, output: expect.stringContaining("Every end-to-end test in ./b was skipped") });
    expect(await run(["./c"])).toMatchObject({ code: 1, output: expect.stringContaining("No end-to-end test ran in ./c") });
    expect(await run(["./g"])).toMatchObject({ code: 4, output: expect.stringContaining("Every end-to-end test in ./g was skipped") });
    expect(await run(["./g", "./h"])).toMatchObject({ code: 4 });
    expect(await run(["./g", "./i"])).toMatchObject({ code: 4 });
    for (const packages of [["./d"], ["./e"], ["./f"]]) {
      expect(await run(packages)).toMatchObject({ code: 4, output: expect.stringContaining(packages[0] === "./e" ? "No end-to-end test ran in ./e" : `Every end-to-end test in ${packages[0]} was skipped`) });
    }
  }, 120_000);

  function request(inputs: Readonly<Record<string, readonly string[]>>): CheckRequest {
    return { repositoryRoot: root, unitRoot: ".", params: {}, inputs, changes };
  }
});
