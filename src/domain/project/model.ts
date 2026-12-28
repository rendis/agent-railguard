import type { DesiredState } from "../project-state/desired-state.js";
import type { CatalogSnapshot } from "../catalog/model.js";
import type { ManagedProjection } from "../projection/model.js";
import type { RepositorySnapshot } from "../repository/model.js";
import type { RepositoryAssessmentResult } from "../repository/model.js";
import type { ReadyResolution } from "../resolution/model.js";
import type { Diagnostic, HarnessTargetId, ReadonlyBytes } from "../shared/types.js";

export interface ProjectConfiguration {
  readonly state: Pick<DesiredState, "selections" | "projects" | "scope">;
  readonly bytes: ReadonlyBytes;
}

export interface ProjectProjection extends ManagedProjection {
  readonly diagnostics: readonly Diagnostic[];
}

export interface ProjectArtifactProjector {
  project(
    resolution: ReadyResolution,
    catalog: CatalogSnapshot,
    snapshot: RepositorySnapshot,
    assessment: RepositoryAssessmentResult,
    targets: readonly HarnessTargetId[],
    configuration: ProjectConfiguration,
  ): Promise<ProjectProjection>;
}

export interface ProjectProjectionCoordinator {
  coordinate(projections: readonly ProjectProjection[]): ProjectProjection;
}

export interface GitHookInventory {
  executableDefaultHooks(rootRealPath: string): Promise<readonly string[]>;
}
