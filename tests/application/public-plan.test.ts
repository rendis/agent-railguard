import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultApplication } from "../../src/application/composition-root.js";
import { exportPublicPlan } from "../../src/application/serialization/public-plan.js";
import { componentRef, harnessTargetId } from "../../src/domain/shared/types.js";
import { createTempRepository } from "../helpers/temp-repository.js";

const execute = promisify(execFile);
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe("public plan contract", () => {
  it("exports only reviewable intent", async () => {
    const repository = await goRepository();
    const runtime = await createDefaultApplication({ catalogFile: resolve("railguard.yaml") });
    cleanups.push(repository.cleanup, runtime.dispose);

    const scan = await runtime.application.scan(repository.root);
    if (scan.kind !== "ready") throw new Error("Expected a ready scan");
    const preparation = await runtime.application.preparePlan(
      scan,
      [
        {
          ref: componentRef("verification-profile:go-quality"),
          inputs: { test_packages: ["./cmd/...", "./internal/..."] },
        },
      ],
      [harnessTargetId("codex")],
      "reconcile",
    );
    if (preparation.plan?.kind !== "ready" || preparation.resolution.kind !== "ready") {
      throw new Error("Expected a ready plan");
    }

    const exported = exportPublicPlan({
      catalog: scan.catalog,
      resolution: preparation.resolution,
      plan: preparation.plan,
    });
    const encoded = JSON.stringify(exported);

    expect(exported).toMatchObject({
      schema: "railguard/plan/v1",
      plan_id: preparation.plan.id,
      mode: "reconcile",
      desired_after: {
        schema: "railguard/project/v1",
        targets: ["codex"],
        selections: [
          {
            ref: "verification-profile:go-quality",
            inputs: { test_packages: ["./cmd/...", "./internal/..."] },
          },
        ],
      },
    });
    expect(encoded).not.toContain(repository.root);
    expect(encoded).not.toContain("bytes");
    expect(encoded).not.toContain("preimage");
    expect(encoded).not.toContain("desiredBefore");
  });

  it("preserves project overrides across a sync plan, its apply and a second scan", async () => {
    const projects = {
      nested: { inputs: { "verification-profile:go-quality": { test_packages: ["./nestedcmd/..."] } } },
    };
    const repository = await createTempRepository({
      "go.mod": "module example.com/root\n",
      "nested/go.mod": "module example.com/nested\n",
      ".railguard/project.yaml": `schema: railguard/project/v1
targets: [gemini]
selections:
  - ref: verification-profile:go-quality
    inputs: { test_packages: ["./rootcmd/..."] }
projects:
  nested:
    inputs:
      verification-profile:go-quality:
        test_packages: ["./nestedcmd/..."]
`,
    });
    const runtime = await createDefaultApplication({ catalogFile: resolve("railguard.yaml") });
    cleanups.push(repository.cleanup, runtime.dispose);
    await execute("git", ["init", "--quiet", repository.root]);
    const scan = await runtime.application.scan(repository.root);
    if (scan.kind !== "ready") throw new Error("Expected a ready scan");
    const preparation = await runtime.application.prepareSync(scan);
    if (preparation.plan?.kind !== "ready" || preparation.resolution.kind !== "ready") {
      throw new Error("Expected a ready plan");
    }
    const exported = exportPublicPlan({ catalog: scan.catalog, resolution: preparation.resolution, plan: preparation.plan });
    expect(exported.desired_after?.projects).toEqual(projects);
    expect(preparation.plan.operations.map(({ path }) => path)).not.toContain(".railguard/project.yaml");
    expect((await runtime.application.apply(preparation.plan)).kind).toBe("applied");
    const script = await readFile(resolve(repository.root, ".railguard/verify.sh"), "utf8");
    expect(script).toContain("./rootcmd/...");
    expect(script).toContain("./nestedcmd/...");
    const installed = await runtime.application.scan(repository.root);
    if (installed.kind !== "ready") throw new Error("Expected a ready scan");
    expect(installed.desired?.state.projects).toEqual(projects);
    expect((await runtime.application.prepareSync(installed)).plan).toMatchObject({ kind: "ready", operations: [] });
  });

  it("keeps a component the project disables in the exported plan", async () => {
    const repository = await goRepository();
    const runtime = await createDefaultApplication({ catalogFile: resolve("railguard.yaml") });
    cleanups.push(repository.cleanup, runtime.dispose);

    const scan = await runtime.application.scan(repository.root);
    if (scan.kind !== "ready") throw new Error("Expected a ready scan");
    const preparation = await runtime.application.preparePlan(
      scan,
      [
        { ref: componentRef("pack:go-service-foundation") },
        { ref: componentRef("git-gate:pre-commit-check"), disabled: true },
      ],
      [harnessTargetId("codex")],
      "reconcile",
    );
    if (preparation.plan?.kind !== "ready" || preparation.resolution.kind !== "ready") {
      throw new Error("Expected a ready plan");
    }

    const exported = exportPublicPlan({
      catalog: scan.catalog,
      resolution: preparation.resolution,
      plan: preparation.plan,
    });
    // A connection names both hooks, so the one that is off stays and says so when it runs.
    expect(preparation.plan.operations.map(({ path }) => path)).toEqual(expect.arrayContaining([".railguard/hooks/pre-commit", ".railguard/hooks/pre-push"]));
    expect(exported.desired_after?.selections).toContainEqual({ ref: "git-gate:pre-commit-check", inputs: {}, disabled: true });
  });
});

async function goRepository() {
  const repository = await createTempRepository({
    "go.mod": "module example.com/public-plan\n\ngo 1.24\n",
    "README.md": "# fixture\n",
  });
  await execute("git", ["init", "--quiet", repository.root]);
  return repository;
}
