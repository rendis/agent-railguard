import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { NodeRepositoryInventory } from "../../src/adapters/platform/repository-inventory/node-repository-inventory.js";
import { InstructionProjector } from "../../src/adapters/project/instructions/instruction-projector.js";
import { FilesystemCatalog } from "../../src/catalog/filesystem-catalog.js";
import { DefaultResolver } from "../../src/domain/resolution/resolver.js";
import {
  capabilityId,
  componentRef,
  harnessTargetId,
  languageId,
  projectUnitId,
  relativePosixPath,
} from "../../src/domain/shared/types.js";
import { createTempRepository } from "../helpers/temp-repository.js";
import { repositoryAssessment } from "../helpers/repository-assessment.js";
import { registeredLanguages } from "../helpers/languages.js";

const configuration = { state: { selections: [] } };

describe("InstructionProjector", () => {
  it("renders each canonical instruction section once from the resolved catalog", async () => {
    const repository = await createTempRepository({
      "AGENTS.md": "# Project-owned instructions\n",
      "go.mod": "module example.com/instructions\n\ngo 1.24\n",
    });
    try {
      const catalogResult = await new FilesystemCatalog({
        catalogFile: resolve("railguard.yaml"),
        supportedLanguages: registeredLanguages(),
      }).load();
      if (catalogResult.kind !== "ready") {
        throw new Error("Expected the central catalog to be valid");
      }
      const resolution = new DefaultResolver().resolve({
        catalog: catalogResult.catalog,
        directSelections: [
          componentRef("verification-profile:go-quality"),
          componentRef("git-gate:pre-commit-check"),
          componentRef("skill:testing"),
        ],
        projectUnits: [
          {
            id: projectUnitId("unit:go"),
            root: relativePosixPath("go"),
            languages: [languageId("go")],
          },
        ],
        targets: [
          {
            target: harnessTargetId("codex"),
            capabilities: [
              capabilityId("project.instructions"),
              capabilityId("project.skills"),
            ],
          },
        ],
      });
      if (resolution.kind !== "ready") {
        throw new Error("Expected the instruction selection to resolve");
      }
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);

      const projection = await new InstructionProjector().project(
        resolution,
        catalogResult.catalog,
        snapshot,
        repositoryAssessment(snapshot, [{ id: projectUnitId("unit:go"), root: relativePosixPath("go"), languages: [languageId("go")], manifests: [], evidence: [], nativeTasks: [] }]),
        [harnessTargetId("codex")],
        configuration,
      );
      const sections = projection.units
        .filter((unit) => unit.kind === "artifact" && unit.intent.kind === "managed-section")
        .map((unit) => unit.kind === "artifact" && unit.intent.kind === "managed-section"
          ? { id: unit.intent.sectionId, path: unit.intent.path, body: unit.intent.body }
          : null)
        .filter((unit): unit is NonNullable<typeof unit> => unit !== null);

      expect(sections).toMatchObject([{ id: "workflow", path: "AGENTS.md" }]);
      const body = sections[0]?.body;
      expect(body).toContain("Follow the project’s workflow first.");
      expect(body).toContain("Use the project’s verification steps");
      expect(body).toContain("same revision and scope");
      expect(body).toContain("Fix failures at their source. Never bypass hooks or loosen checks");
      expect(body).toContain("If none are defined, run");
      expect(body).toContain("Stack: go");
      expect(body).toContain(".agents/skills/<skill>/SKILL.md");
      expect(body).toContain(".railguard/bin/railguard check --changed");
      expect(body).toContain(".railguard/bin/railguard verify`");
      expect(body?.length).toBeLessThan(600);
    } finally {
      await repository.cleanup();
    }
  });

  it("renders one canonical skill workflow pointer in the shared mapping", async () => {
    const repository = await createTempRepository({});
    try {
      const catalogResult = await new FilesystemCatalog({
        catalogFile: resolve("railguard.yaml"),
        supportedLanguages: registeredLanguages(),
      }).load();
      if (catalogResult.kind !== "ready") throw new Error("Expected valid catalog");
      const targets = [harnessTargetId("codex"), harnessTargetId("claude-code")];
      const resolution = new DefaultResolver().resolve({
        catalog: catalogResult.catalog,
        directSelections: [componentRef("skill:testing")],
        projectUnits: [],
        targets: targets.map((target) => ({
          target,
          capabilities: [capabilityId("project.instructions"), capabilityId("project.skills")],
        })),
      });
      if (resolution.kind !== "ready") throw new Error("Expected ready resolution");
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);

      const projection = await new InstructionProjector().project(
        resolution,
        catalogResult.catalog,
        snapshot,
        repositoryAssessment(snapshot),
        targets,
        configuration,
      );
      const mapping = projection.units.find(
        (unit) => unit.kind === "artifact" &&
          unit.intent.kind === "managed-section" &&
          unit.intent.sectionId === "workflow",
      );
      if (mapping?.kind !== "artifact" || mapping.intent.kind !== "managed-section") {
        throw new Error("Expected skills mapping");
      }
      expect(mapping.intent.body).toContain(
        ".agents/skills/<skill>/SKILL.md",
      );
      expect(mapping.intent.body).not.toContain(".claude/skills/");
      expect(mapping.intent.body).not.toContain(".railguard/bin/");
    } finally {
      await repository.cleanup();
    }
  });
});
