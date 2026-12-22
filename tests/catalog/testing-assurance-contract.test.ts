import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { FilesystemCatalog } from "../../src/catalog/filesystem-catalog.js";
import { componentRef } from "../../src/domain/shared/types.js";
import { registeredLanguages } from "../helpers/languages.js";

describe("testing assurance contract", () => {
  it("keeps full verification with the outer workflow for an unchanged candidate", async () => {
    const [delivery, go, testing] = await Promise.all(
      ["develop-hexagonal-service", "develop-go-hexagonal-service", "testing"]
        .map((id) => readFile(`skills/${id}/SKILL.md`, "utf8")),
    );
    expect(delivery).toContain("`railguard check`");
    expect(delivery).toContain("`railguard verify` once");
    expect(delivery).not.toMatch(/\*\*Deliver\.\*\*.*run .*final gate/i);
    expect(go).not.toContain("At Verify and Deliver");
    expect(testing).toContain("outer workflow");
  });

  it("carries planned cases through observed failure, rejected wrong implementations and honest evidence", async () => {
    const skill = await readFile("skills/testing/SKILL.md", "utf8");
    expect(skill).toContain("every rule in scope has a planned case");
    expect(skill).toContain("A timeout, broken setup or unrelated error is not RED");
    expect(skill).toContain("never from the code under test");
    expect(skill).toContain("`railguard verify`");
    expect(skill).toContain("Do not lower a threshold");
  });

  it("keeps Go coverage facts separate from contextual gap closure", async () => {
    const skill = await readFile("skills/test-go-service/SKILL.md", "utf8");
    expect(skill).toContain("A passing percentage is only a floor");
    expect(skill).toContain("the changed or audited scope");
    expect(skill).toContain("zero unclassified gaps");
    expect(skill).toContain("`--changed` measures only changed lines");
  });

  it("keeps thresholds mechanical and challenges changed-scope gaps before delivery", async () => {
    const [deterministicGate, qualityProfiles, reviewSkill, delivery, e2e] =
      await Promise.all([
        readFile("skills/configure-go-quality/references/deterministic-gate.md", "utf8"),
        readFile("skills/configure-go-quality/references/quality-profiles.md", "utf8"),
        readFile("skills/review-go-quality/SKILL.md", "utf8"),
        readFile("skills/develop-go-hexagonal-service/references/verification.md", "utf8"),
        readFile("skills/build-e2e-test-suite/SKILL.md", "utf8"),
      ]);

    expect(deterministicGate).toContain("mechanical regression floor");
    expect(deterministicGate).toContain("does not classify uncovered behavior");
    expect(qualityProfiles).toContain("semantic test completeness");
    expect(reviewSkill).toContain("load `test-go-service`");
    expect(reviewSkill).toContain("the change touches Go production");
    expect(reviewSkill).toContain("passing percentage");
    expect(reviewSkill).toContain("unclassified in-scope block");
    expect(delivery).toContain("zero unclassified gaps");
    expect(delivery).toContain("`planned`, `blocked`, or `unavailable`");
    expect(delivery).toContain("cannot be reclassified as `out_of_scope`");
    expect(e2e).toContain("do not create scenarios for internal branches");
  });

  it("installs the Go gap-analysis contract without selecting optional assurance profiles", async () => {
    const result = await new FilesystemCatalog({
      catalogFile: resolve("railguard.yaml"),
      supportedLanguages: registeredLanguages(),
    }).load();
    if (result.kind !== "ready") throw new Error("Expected the real catalog to be ready");

    const review = result.catalog.components.find(
      (component) => component.ref === componentRef("skill:review-go-quality"),
    );
    expect(review?.relations.map((relation) => [relation.kind, relation.target])).toContainEqual([
      "requires",
      componentRef("skill:test-go-service"),
    ]);

    const configure = result.catalog.components.find(
      (component) => component.ref === componentRef("skill:configure-go-quality"),
    );
    expect(configure?.relations
      .filter((relation) => relation.target.startsWith("verification-profile:"))
      .map((relation) => relation.target)).toEqual([
      componentRef("verification-profile:go-quality"),
    ]);
    const baseline = result.catalog.components.find(
      (component) => component.ref === componentRef("verification-profile:go-quality"),
    );
    expect(baseline?.kind === "verification-profile" ? baseline.checks.map((check) => check.id) : null)
      .toEqual(["format", "vet", "test", "race", "dead-code"]);
    expect(baseline?.kind === "verification-profile"
      ? baseline.checks.map((check) => check.stage)
      : null).toEqual(["check", "check", "check", "verify", "verify"]);
  });
});
