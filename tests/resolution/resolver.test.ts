import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { FilesystemCatalog } from "../../src/catalog/filesystem-catalog.js";
import type { CatalogSnapshot } from "../../src/domain/catalog/model.js";
import { DefaultResolver } from "../../src/domain/resolution/resolver.js";
import {
  capabilityId,
  componentRef,
  harnessTargetId,
  languageId,
  projectUnitId,
  relativePosixPath,
} from "../../src/domain/shared/types.js";
import { registeredLanguages } from "../helpers/languages.js";

const direct = componentRef("skill:develop-go-hexagonal-service");
const codex = harnessTargetId("codex");
const projectInstructions = capabilityId("project.instructions");
const projectSkills = capabilityId("project.skills");
const codexCapabilities = [projectInstructions, projectSkills] as const;

describe("DefaultResolver", () => {
  it("resolves the Go skill dependencies and only recommends verification", async () => {
    const result = new DefaultResolver().resolve({
      catalog: await loadCatalog(),
      directSelections: [direct],
      projectUnits: [goUnit()],
      targets: [{ target: codex, capabilities: codexCapabilities }],
    });

    expect(result.kind).toBe("ready");
    expect(result.components.map((component) => component.ref)).toEqual([
      "skill:configure-go-quality",
      "skill:design-tests",
      "skill:build-e2e-test-suite",
      "skill:tdd",
      "skill:develop-hexagonal-service",
      "skill:test-go-service",
      "skill:review-go-quality",
      "skill:develop-go-hexagonal-service",
    ]);
    expect(result.components.filter((component) => component.direct).map((entry) => entry.ref)).toEqual([
      direct,
    ]);
    expect(
      result.components.find((component) => component.ref === "skill:configure-go-quality")
        ?.includedBy.map((cause) => cause.from),
    ).toEqual(["skill:develop-go-hexagonal-service", "skill:review-go-quality"]);
    expect(result.recommendations.map(({ ref }) => ref)).toContain("verification-profile:go-quality");
    expect(
      result.components.find((component) => component.ref === "skill:design-tests")?.includedBy
        .map((cause) => cause.from)
        .sort(),
    ).toEqual([
      "skill:build-e2e-test-suite",
      "skill:develop-hexagonal-service",
      "skill:tdd",
      "skill:test-go-service",
    ]);
    expect(result.blockers).toEqual([]);
  });

  it("includes both default Git gates when Go quality is selected explicitly", async () => {
    const result = new DefaultResolver().resolve({
      catalog: await loadCatalog(),
      directSelections: [componentRef("verification-profile:go-quality")],
      projectUnits: [goUnit()],
      targets: [],
    });

    expect(result.kind).toBe("ready");
    for (const gate of ["git-gate:pre-commit-check", "git-gate:pre-push-verify"]) {
      expect(result.components.find(({ ref }) => ref === gate)?.includedBy).toMatchObject([
        { kind: "includes", from: "verification-profile:go-quality" },
      ]);
    }
    expect(result.blockers).toEqual([]);
  });

  it("keeps a direct selection valid when no language was detected", async () => {
    const result = new DefaultResolver().resolve({
      catalog: await loadCatalog(),
      directSelections: [direct],
      projectUnits: [],
      targets: [{ target: codex, capabilities: codexCapabilities }],
    });

    expect(result.kind).toBe("ready");
    expect(result.components.find((component) => component.ref === direct)?.applicability).toEqual({
      kind: "unverified",
      declaredLanguages: ["go"],
      observedLanguages: [],
    });
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
      "resolution.selection.applicability-unverified",
    );
  });

  it("returns a canonical blocked preview for unknown selections and missing capabilities", async () => {
    const catalog = await loadCatalog();
    const unknown = componentRef("skill:not-in-catalog");
    const result = new DefaultResolver().resolve({
      catalog,
      directSelections: [unknown, direct, componentRef("verification-profile:go-quality"), unknown],
      projectUnits: [goUnit()],
      targets: [{ target: codex, capabilities: [] }],
    });

    expect(result.kind).toBe("blocked");
    expect(result.blockers.filter((blocker) => blocker.kind === "unknown-selection")).toEqual([
      { kind: "unknown-selection", component: unknown },
    ]);
    expect(
      result.blockers.filter((blocker) => blocker.kind === "unsupported-capability"),
    ).toHaveLength(8);
    expect(result.components).toHaveLength(11);
  });

  it("accepts an empty desired state", async () => {
    const result = new DefaultResolver().resolve({
      catalog: await loadCatalog(),
      directSelections: [],
      projectUnits: [],
      targets: [{ target: codex, capabilities: [] }],
    });

    expect(result.kind).toBe("ready");
    expect(result.components).toEqual([]);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects an internal instruction mapping as a direct selection", async () => {
    const mapping = componentRef("instruction-fragment:skills-mapping");
    const result = new DefaultResolver().resolve({
      catalog: await loadCatalog(),
      directSelections: [mapping],
      projectUnits: [],
      targets: [{ target: codex, capabilities: [projectInstructions] }],
    });

    expect(result.kind).toBe("blocked");
    if (result.kind === "blocked") {
      expect(result.blockers).toContainEqual({
        kind: "unknown-selection",
        component: mapping,
      });
      expect(result.components).toEqual([]);
      expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
        "resolution.selection.unknown",
      );
    }
  });

  it("blocks every Git gate while no verification profile is selected", async () => {
    const preCommit = componentRef("git-gate:pre-commit-check");
    const prePush = componentRef("git-gate:pre-push-verify");
    const result = new DefaultResolver().resolve({
      catalog: await loadCatalog(),
      directSelections: [prePush, preCommit],
      projectUnits: [pythonUnit()],
      targets: [{ target: codex, capabilities: [] }],
    });

    expect(result.kind).toBe("blocked");
    expect(result.components.map((component) => component.ref)).toEqual([preCommit, prePush]);
    expect(result.blockers).toEqual([
      { kind: "git-gate-without-profile", component: preCommit },
      { kind: "git-gate-without-profile", component: prePush },
    ]);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "resolution.git-gate.profile-missing",
        severity: "blocked",
        subjects: [preCommit],
      }),
      expect.objectContaining({
        code: "resolution.git-gate.profile-missing",
        severity: "blocked",
        subjects: [prePush],
      }),
    ]);
  });

  it("runs a Git gate with any verification profile without anchoring it to a stack", async () => {
    const gate = componentRef("git-gate:pre-commit-check");
    const secretGuard = componentRef("verification-profile:secret-guard");
    const result = new DefaultResolver().resolve({
      catalog: await loadCatalog(),
      directSelections: [gate, secretGuard],
      projectUnits: [pythonUnit()],
      targets: [{ target: codex, capabilities: [] }],
    });

    expect(result.kind).toBe("ready");
    expect(result.components.map((component) => component.ref)).toEqual([gate, "git-gate:pre-push-verify", secretGuard]);
    expect(result.diagnostics).toEqual([]);
  });

  it("respects disabled defaults and an alternative gate for the same event", async () => {
    const profile = componentRef("verification-profile:secret-guard");
    const push = componentRef("git-gate:pre-push-check");
    const result = new DefaultResolver().resolve({
      catalog: await loadCatalog(), directSelections: [profile, push], targets: [], projectUnits: [],
      disabled: [componentRef("git-gate:pre-commit-check")],
    });
    expect(result.kind).toBe("ready");
    expect(result.components.map(({ ref }) => ref)).toEqual([push, profile]);
  });

  it("applies the same gate defaults, substitutions and opt-outs through the Go pack", async () => {
    const catalog = await loadCatalog();
    const gates = (add: string[], disable: string[] = []) => {
      const result = new DefaultResolver().resolve({
        catalog,
        directSelections: ["pack:go-service-foundation", ...add].map(componentRef),
        disabled: disable.map(componentRef),
        projectUnits: [goUnit()],
        targets: [{ target: codex, capabilities: codexCapabilities }],
      });
      expect(result.kind).toBe("ready");
      return result.components.map(({ ref }) => ref).filter(ref => ref.startsWith("git-gate:"));
    };
    const defaults = ["git-gate:pre-commit-check", "git-gate:pre-push-verify"];
    const replacements = ["git-gate:pre-commit-verify", "git-gate:pre-push-check"];
    expect(gates([])).toEqual(defaults);
    expect(gates(replacements)).toEqual(replacements);
    expect(gates([], defaults)).toEqual([]);
  });

  it("accepts a Git gate whose profile arrives through another selection", async () => {
    const gate = componentRef("git-gate:pre-push-check");
    const result = new DefaultResolver().resolve({
      catalog: await loadCatalog(),
      directSelections: [gate, componentRef("pack:go-service-foundation")],
      projectUnits: [goUnit()],
      targets: [{ target: codex, capabilities: codexCapabilities }],
    });

    expect(result.kind).toBe("ready");
    expect(result.components.map((component) => component.ref)).toContain(
      "verification-profile:go-quality",
    );
  });

  it("resolves a pack through the same graph as its explicit direct selections", async () => {
    const catalog = await loadCatalog();
    const resolver = new DefaultResolver();
    const targetFacts = [{ target: codex, capabilities: [projectSkills] }] as const;
    const fromPack = resolver.resolve({
      catalog,
      directSelections: [componentRef("pack:testing-foundation")],
      projectUnits: [],
      targets: targetFacts,
    });
    const explicit = resolver.resolve({
      catalog,
      directSelections: [
        componentRef("skill:build-e2e-test-suite"),
        componentRef("skill:define-acceptance-criteria"),
        componentRef("skill:tdd"),
      ],
      projectUnits: [],
      targets: targetFacts,
    });

    expect(fromPack.kind).toBe("ready");
    expect(explicit.kind).toBe("ready");
    expect(
      fromPack.components
        .filter((component) => component.ref !== "pack:testing-foundation")
        .map((component) => component.ref),
    ).toEqual(explicit.components.map((component) => component.ref));
    expect(
      fromPack.components.find(
        (component) => component.ref === "skill:build-e2e-test-suite",
      )?.includedBy,
    ).toContainEqual(
      expect.objectContaining({
        kind: "includes",
        from: "pack:testing-foundation",
      }),
    );
  });

  it.each(["change-guard", "go-quality"])("allows disabling %s in the Go pack while retaining its skills", async (id) => {
    const catalog = await loadCatalog();
    const resolver = new DefaultResolver();
    const pack = componentRef("pack:go-service-foundation");
    const profile = componentRef(`verification-profile:${id}`);
    const targets = [{ target: codex, capabilities: codexCapabilities }] as const;
    const included = resolver.resolve({ catalog, directSelections: [pack], projectUnits: [goUnit()], targets });
    const disabled = resolver.resolve({ catalog, directSelections: [pack], disabled: [profile], projectUnits: [goUnit()], targets });

    expect(included.components.map((component) => component.ref)).toContain(profile);
    expect(disabled.kind).toBe("ready");
    expect(disabled.components.map((component) => component.ref)).not.toContain(profile);
    expect(disabled.components.map((component) => component.ref)).toContain("skill:configure-go-quality");
    expect(disabled.components.map((component) => component.ref)).toContain("verification-profile:secret-guard");
  });

  it("blocks disabling a component that another selected component requires", async () => {
    const result = new DefaultResolver().resolve({
      catalog: await loadCatalog(),
      directSelections: [componentRef("pack:testing-foundation")],
      disabled: [componentRef("skill:design-tests")],
      projectUnits: [],
      targets: [{ target: codex, capabilities: [projectSkills] }],
    });

    expect(result.kind).toBe("blocked");
    expect(result.blockers).toEqual([
      { kind: "disabled-required", component: "skill:design-tests", requiredBy: ["skill:build-e2e-test-suite", "skill:tdd"] },
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain("resolution.selection.disabled-required");
  });

  it("is invariant to duplicate and permuted normalized inputs", async () => {
    const catalog = await loadCatalog();
    const resolver = new DefaultResolver();
    const first = resolver.resolve({
      catalog,
      directSelections: [direct],
      projectUnits: [goUnit(), pythonUnit()],
      targets: [{ target: codex, capabilities: codexCapabilities }],
    });
    const second = resolver.resolve({
      catalog,
      directSelections: [direct, direct],
      projectUnits: [pythonUnit(), goUnit()],
      targets: [
        { target: codex, capabilities: [] },
        { target: codex, capabilities: [projectInstructions, projectSkills, projectSkills] },
      ],
    });

    expect(second).toEqual(first);
  });

  it("projects recommends without expanding closure and blocks a selected conflict", async () => {
    const original = await loadCatalog();
    const configure = componentRef("skill:configure-go-quality");
    const tdd = componentRef("skill:tdd");
    const catalog: CatalogSnapshot = Object.freeze({
      ...original,
      components: Object.freeze(
        original.components.map((component) =>
          component.ref === configure
            ? Object.freeze({
                ...component,
                relations: Object.freeze([
                  {
                    kind: "recommends" as const,
                    target: tdd,
                    reason: "Quality setup benefits from a test-first workflow.",
                  },
                  {
                    kind: "conflicts" as const,
                    target: tdd,
                    reason: "Synthetic conflict for the resolver contract.",
                  },
                ]),
              })
            : component,
        ),
      ),
    });
    const resolver = new DefaultResolver();

    const recommended = resolver.resolve({
      catalog,
      directSelections: [configure],
      projectUnits: [goUnit()],
      targets: [{ target: codex, capabilities: codexCapabilities }],
    });
    expect(recommended.kind).toBe("ready");
    expect(recommended.components.map((component) => component.ref)).toEqual([configure]);
    expect(recommended.recommendations.map((component) => component.ref)).toEqual([tdd]);

    const conflicted = resolver.resolve({
      catalog,
      directSelections: [configure, tdd],
      projectUnits: [goUnit()],
      targets: [{ target: codex, capabilities: codexCapabilities }],
    });
    expect(conflicted.kind).toBe("blocked");
    expect(conflicted.blockers.some((blocker) => blocker.kind === "conflict")).toBe(true);
  });
});

function goUnit() {
  return {
    id: projectUnitId("unit:go"),
    root: relativePosixPath("go"),
    languages: [languageId("go")],
  } as const;
}

function pythonUnit() {
  return {
    id: projectUnitId("unit:python"),
    root: relativePosixPath("python"),
    languages: [languageId("python")],
  } as const;
}

async function loadCatalog(): Promise<CatalogSnapshot> {
  const result = await new FilesystemCatalog({
    catalogFile: resolve("railguard.yaml"),
    supportedLanguages: registeredLanguages(),
  }).load();
  if (result.kind !== "ready") {
    throw new Error("Expected the authoring catalog to be valid");
  }
  return result.catalog;
}
