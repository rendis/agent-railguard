import type { CatalogSnapshot } from "../../../domain/catalog/model.js";
import type {
  ProjectArtifactProjector,
  ProjectConfiguration,
  ProjectProjection,
} from "../../../domain/project/model.js";
import type { RepositoryAssessmentResult, RepositorySnapshot } from "../../../domain/repository/model.js";
import type { ReadyResolution } from "../../../domain/resolution/model.js";
import {
  capabilityId,
  compareUtf8,
  harnessTargetId,
  semVer,
  type HarnessTargetId,
} from "../../../domain/shared/types.js";
import { projectProjectionTargetId } from "../../../domain/projection/model.js";
import { instructionDiagnostics, instructionPath } from "./instruction-topology.js";
import { skillInstallationRoots } from "../skills/skill-installation-roots.js";

export class InstructionProjector implements ProjectArtifactProjector {
  public async project(
    resolution: ReadyResolution,
    _catalog: CatalogSnapshot,
    snapshot: RepositorySnapshot,
    assessment: RepositoryAssessmentResult,
    targets: readonly HarnessTargetId[],
    { state }: Pick<ProjectConfiguration, "state">,
  ): Promise<ProjectProjection> {
    const sources = resolution.components.map(({ ref }) => ref).sort(compareUtf8);
    const diagnostics = instructionDiagnostics(snapshot);
    const identity = instructionProjectionIdentity();
    if (diagnostics.length > 0 || sources.length === 0) {
      return { identity, units: [], diagnostics };
    }

    const languages = [...new Set(assessment.projectUnits.flatMap((unit) => unit.languages))].sort(compareUtf8);
    const lines = ["## Railguard", "", "Follow the project’s workflow first.", ""];
    if (languages.length > 0) lines.push(`- Stack: ${languages.join(", ")}.`);
    const root = skillInstallationRoots(targets)[0];
    if (root && sources.some((ref) => ref.startsWith("skill:"))) {
      lines.push(`- Read the relevant \`${root.path}/<skill>/SKILL.md\` before working.`);
    }
    if (sources.some((ref) => ref.startsWith("verification-profile:"))) {
      lines.push(
        state.scope === "repositories"
          ? "- Use the verification steps of the repository you change. If it defines none, run `.railguard/bin/railguard --cwd <repository> check --changed` as you work and `.railguard/bin/railguard --cwd <repository> verify --changed` before delivery."
          : "- Use the project’s verification steps. If none are defined, run `.railguard/bin/railguard check --changed` as you work and `.railguard/bin/railguard verify` before delivery.",
        "- Reuse passes only for the same revision and scope with unchanged inputs.",
        "- Fix failures at their source. Never bypass hooks or loosen checks.",
      );
    }

    return {
      identity,
      diagnostics,
      units: [{
        kind: "artifact",
        ownershipId: "project.instructions.workflow",
        sources,
        intent: {
          kind: "managed-section",
          owner: "project:workflow",
          path: instructionPath,
          sectionId: "workflow",
          body: lines.join("\n"),
          mode: 0o644,
          markerStyle: "markdown",
        },
      }],
    };
  }
}

function instructionProjectionIdentity() {
  return Object.freeze({
    target: projectProjectionTargetId,
    adapter: Object.freeze({
      id: harnessTargetId("instructions"),
      version: semVer("0.1.0"),
    }),
    capabilities: Object.freeze([capabilityId("project.instructions")]),
  });
}
