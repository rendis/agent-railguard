import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FilesystemCatalog } from "../../src/catalog/filesystem-catalog.js";
import { DesiredStateModule } from "../../src/domain/project-state/desired-state.js";
import { compileGlobs } from "../../src/domain/verification/change-guard.js";
import { planVerification } from "../../src/domain/verification/plan.js";
import { registeredLanguages } from "../helpers/languages.js";

const loaded = await new FilesystemCatalog({
  catalogFile: fileURLToPath(new URL("../../railguard.yaml", import.meta.url)),
  supportedLanguages: registeredLanguages(),
}).load();
if (loaded.kind !== "ready") throw new Error("Expected the shipped catalog");
const catalog = loaded.catalog;
const ref = "verification-profile:change-guard";
const profile = catalog.components.find((entry) => entry.ref === ref);
if (profile?.kind !== "verification-profile") throw new Error("Expected the change guard profile");
const project = "schema: railguard/project/v1\ntargets: []\nselections:\n  - ref: " + ref + "\n";
const state = new DesiredStateModule();

describe("change guard policy", () => {
  it("applies the new defaults without rewriting a project that inherits them", () => {
    const result = state.evaluate({ kind: "yaml", source: project }, catalog);
    expect(result.kind).toBe("ready");
    if (result.kind !== "ready") return;
    expect(result.bytes.toString()).toBe(project);
    const plan = planVerification([profile], [], new Map([[profile.ref, result.state.selections[0]!.inputs]]));
    expect(plan.checks[0]?.inputs.finding_policy)
      .toEqual(["change-size=warn", "protected-config=block", "test-deleted=warn"]);
  });

  it("defines test and protected paths in the catalog, including nested units", () => {
    const inputs = planVerification([profile], [], new Map()).checks[0]!.inputs;
    const test = compileGlobs(inputs.test_paths!);
    for (const file of ["x_test.go", "tests/a.rs", "src/test/java/demo/PriceIT.java", "test_svc.py", "foo_test.py",
      "pkg/src/integrationTest/java/CartIT.java", "nested/__tests__/price.ts", "pkg/price.spec.tsx", "svc/a.test.mjs", "add.feature"]) {
      expect(test(file), file).toBe(true);
    }
    for (const file of ["main/UNIT.java", "src/main/java/UNIT.java", "src/price.ts", "src/contest.go", "tests/data.json"]) {
      expect(test(file), file).toBe(false);
    }
    const protectedPath = compileGlobs(inputs.protected_paths!);
    expect(protectedPath("nested/vitest.config.ts")).toBe(true);
    expect(protectedPath(".railguard/project.yaml")).toBe(false);
  });

  it.each(["test-removed=block", "test-deleted=justify", "suppression=warn", "change-size=report"])("requires a decision on persisted %s", (retired) => {
    const source = project + `    inputs:\n      finding_policy: [protected-config=block, ${retired}]\n`;
    const result = state.evaluate({ kind: "yaml", source }, catalog);
    expect(result).toMatchObject({
      kind: "invalid",
      diagnostics: [{ code: "project-state.input-value", evidence: [retired] }],
    });
  });

  it("keeps explicit supported levels across a round trip", () => {
    const policy = ["change-size=off", "protected-config=warn", "test-deleted=block"];
    const result = state.evaluate({
      kind: "draft", targets: [], selections: [{ ref, inputs: { finding_policy: policy } }],
    }, catalog);
    expect(result.kind).toBe("ready");
    if (result.kind !== "ready") return;
    expect(state.evaluate({ kind: "yaml", source: result.bytes.toString() }, catalog)).toMatchObject({
      kind: "ready", state: { selections: [{ ref, inputs: { finding_policy: policy } }] },
    });
  });
});
