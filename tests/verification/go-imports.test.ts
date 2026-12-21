import { execFile, execFileSync } from "node:child_process";
import { realpath, writeFile } from "node:fs/promises";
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

/** A legacy core that already imports an adapter, and a branch that adds a new forbidden import. */
describe.skipIf(!hasGo)("go-imports against a real module", () => {
  const process = new NodeProcessRunner();
  const provider = new GoCheckProvider(process);
  let root = "";
  let cleanup: () => Promise<void> = async () => undefined;
  const hexagonal = {
    core_packages: ["./internal/core/..."],
    core_allowed_imports: ["github.com/google/uuid"],
    core_denied_stdlib: ["database/sql", "net/http"],
  };

  beforeAll(async () => {
    const created = await createTempRepository({
      "go.mod": "module example.com/svc\n\ngo 1.22\n",
      "internal/adapters/db/db.go": "package db\n\n// Name is the driver name.\nconst Name = \"db\"\n",
      "internal/core/legacy/legacy.go": "package legacy\n\nimport \"example.com/svc/internal/adapters/db\"\n\n// Driver leaks an adapter into the core.\nconst Driver = db.Name\n",
      "internal/core/order/order.go": "package order\n\nimport \"strings\"\n\n// Name normalizes an order name.\nfunc Name(value string) string { return strings.TrimSpace(value) }\n",
    });
    cleanup = created.cleanup;
    root = await realpath(created.root);
    await git("init", "-q", "-b", "main");
    await git("add", "-A");
    await git("commit", "-qm", "legacy");
    await git("checkout", "-q", "-b", "feature");
    await writeFile(
      join(root, "internal/core/order/order.go"),
      "package order\n\nimport (\n\t\"net/http\"\n\t\"strings\"\n\n\t\"example.com/svc/internal/adapters/db\"\n)\n\n// Name normalizes an order name.\nfunc Name(value string) string { return strings.TrimSpace(value) + db.Name + http.MethodGet }\n",
    );
  }, 60_000);

  afterAll(async () => {
    await cleanup();
  });

  it("checks grouped, single, aliased and dot imports only in the changed file, including tagged sources", async () => {
    const file = "internal/core/tagged/example.go";
    const unit = await createTempRepository({
      "go.mod": "module example.org/shop\n\ngo 1.24\n",
      [file]: `//go:build special

package tagged
// import "example.org/comment"
import "fmt"
import alias "example.org/single"
import (
    "context"
    _ "syscall/js" // A standard package outside most host builds.
    . "example.org/dot"
    _ "example.org/blank" // side effect
    /* "example.org/block/comment" */
    _ \`example.org/raw\`
)
`,
      "internal/core/tagged/legacy.go": '//go:build special\n\npackage tagged\nimport _ "example.org/legacy"\n',
    });
    try {
      const result = await provider.run("go-imports", request({
        repositoryRoot: unit.root, inputs: { ...hexagonal, core_denied_stdlib: ["fmt", "context"] },
        changes: { base: null, baseRef: null, files: new Map([[file, "all"]]), staged: false, deleted: [] },
      }));
      expect(result.status).toBe("failed");
      expect(result.details).toEqual(["fmt", "example.org/single", "context", "example.org/dot", "example.org/blank", "example.org/raw"]
        .map(name => file + ": core imports " + name));
    } finally {
      await unit.cleanup();
    }
  });

  it("matches both ends of a forbidden import even when Go excludes both packages by default", async () => {
    const file = "internal/store/core/order.go";
    const unit = await createTempRepository({
      "go.mod": "module example.org/shop\n\ngo 1.24\n",
      [file]: '//go:build special\n\npackage core\nimport _ "example.org/shop/internal/db"\n',
      "internal/db/db.go": "//go:build special\n\npackage db\n",
    });
    const rule = "./internal/.../core/... -> ./internal/db/...";
    try {
      const result = await provider.run("go-imports", request({
        repositoryRoot: unit.root, inputs: { core_packages: ["disabled"], forbidden_imports: [rule] },
        changes: { base: null, baseRef: null, files: new Map([[file, "all"]]), staged: false, deleted: [] },
      }));
      expect(result).toMatchObject({ status: "failed", details: [expect.stringContaining(rule)] });
    } finally {
      await unit.cleanup();
    }
  });

  it.each([
    { module: "example.org/shop", dependency: "other" },
    { module: "internal", dependency: "net/http" },
  ])("rejects $dependency from ./internal/core in module $module locally and in CI", { tags: ["portable"], timeout: 120_000 }, async ({ module, dependency }) => {
    const file = "internal/core/order.go";
    const unit = await createTempRepository({
      "go.mod": `module ${module}\n\ngo 1.24\n\nrequire other v0.0.0\nreplace other => ./third\n`,
      "third/go.mod": "module other\n\ngo 1.24\n",
      "third/other.go": "package other\n",
      [file]: `package core\nimport _ "strings"\nimport _ "${dependency}"\n`,
    });
    try {
      const result = await provider.run("go-imports", request({
        repositoryRoot: unit.root, inputs: hexagonal,
        changes: { base: null, baseRef: null, files: new Map([[file, "all"]]), staged: false, deleted: [] },
      }));
      expect.soft(result).toMatchObject({ status: "failed", details: [`${file}: core imports ${dependency}`] });
      expect(await runFullCheck(unit.root, provider, "go-imports", { inputs: hexagonal })).toMatchObject({
        code: 1, output: expect.stringContaining(`internal/core: core imports ${dependency}`),
      });
    } finally {
      await unit.cleanup();
    }
  });

  it("keeps local rules when Go cleans redundant path segments", { tags: ["portable"], timeout: 120_000 }, async () => {
    const inputs = { core_packages: ["disabled"], forbidden_imports: ["./internal/core/order/. -> ./internal//adapters/..."] };
    const changes = await new NodeChangeSetReader(process).read(root);
    expect((await provider.run("go-imports", request({ changes, inputs }))).status).toBe("failed");
    expect(await runFullCheck(root, provider, "go-imports", { inputs })).toMatchObject({ code: 1, output: expect.stringContaining("forbidden by") });
  });

  it("judges only the changed core file in delta mode", async () => {
    const outcome = await provider.run("go-imports", request({
      changes: await new NodeChangeSetReader(process).read(root),
      inputs: hexagonal,
    }));

    expect(outcome.status).toBe("failed");
    expect(outcome.details).toEqual([
      "internal/core/order/order.go: core imports net/http",
      "internal/core/order/order.go: core imports example.com/svc/internal/adapters/db",
    ]);
  });

  it("reports the legacy violation too through the verify script", async () => {
    const outcome = await runFullCheck(root, provider, "go-imports", { inputs: hexagonal });

    expect(outcome).toMatchObject({ code: 1 });
    const output = "output" in outcome ? outcome.output : "";
    expect(output).toContain("internal/core/legacy: core imports example.com/svc/internal/adapters/db");
    expect(output).toContain("internal/core/order: core imports net/http");
    expect(output).toContain("3 forbidden import(s)");
  });

  it("enforces custom layering rules", async () => {
    const outcome = await runFullCheck(root, provider, "go-imports", {
      inputs: { core_packages: ["disabled"], forbidden_imports: ["./internal/core/... -> ./internal/adapters/..."] },
    });

    expect(outcome).toMatchObject({ code: 1, output: expect.stringContaining("2 forbidden import(s)") });
    expect(outcome).toMatchObject({ output: expect.stringContaining('(forbidden by "./internal/core/... -> ./internal/adapters/...")') });
  });

  it("passes a clean core and skips when no dependency rule is configured", async () => {
    expect(await runFullCheck(root, provider, "go-imports", {
      inputs: { core_packages: ["./internal/core/order"], core_denied_stdlib: ["none"], forbidden_imports: ["./internal/core/order -> ./internal/core/legacy"] },
    })).toMatchObject({ code: 1, output: expect.stringContaining("core imports example.com/svc/internal/adapters/db") });
    expect(await runFullCheck(root, provider, "go-imports", { inputs: { core_packages: ["disabled"] } }))
      .toEqual({ skipped: "No dependency rule configured" });
  });

  it("lists the violations as debt without failing when the project reports them", async () => {
    const report = { ...hexagonal, on_violation: ["report"] };
    const outcome = await provider.run("go-imports", request({ changes: await new NodeChangeSetReader(process).read(root), inputs: report }));

    expect(outcome).toMatchObject({ status: "passed", summary: "2 forbidden import(s) reported as debt (on_violation=report)" });
    expect(outcome.details).toContain("internal/core/order/order.go: core imports net/http");
    const full = await runFullCheck(root, provider, "go-imports", { inputs: report });
    expect(full).toMatchObject({ code: 0, output: expect.stringContaining("3 forbidden import(s) reported as debt") });
    expect(full).toMatchObject({ output: expect.stringContaining("internal/core/legacy: core imports example.com/svc/internal/adapters/db") });
  });

  it("says when no package matches the core instead of passing in silence", async () => {
    const inputs = { ...hexagonal, core_packages: ["./internal/domain/..."] };

    const full = await runFullCheck(root, provider, "go-imports", { inputs });
    const changed = await provider.run("go-imports", request({ changes: await new NodeChangeSetReader(process).read(root), inputs }));

    expect(full).toMatchObject({ code: 0, output: expect.stringContaining("No package matches core_packages ./internal/domain/...") });
    expect(changed).toMatchObject({ status: "passed", details: [expect.stringContaining("No package matches core_packages ./internal/domain/...")] });
  });

  function request(overrides: Partial<CheckRequest> & { changes: ChangeSet }): CheckRequest {
    return { repositoryRoot: root, unitRoot: ".", params: {}, inputs: {}, ...overrides };
  }

  async function git(...args: string[]): Promise<void> {
    await execute("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { cwd: root });
  }
});
