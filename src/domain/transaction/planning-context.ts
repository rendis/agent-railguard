import type { ManagedArtifactOwnership } from "../ownership/model.js";
import type { ProjectedUnit } from "../projection/model.js";
import type { RepositoryEntry, RepositorySnapshot } from "../repository/model.js";
import {
  compareUtf8,
  relativePosixPath,
  type Diagnostic,
  type RelativePosixPath,
} from "../shared/types.js";
import type { TransactionOperation } from "./model.js";

export const maximumManagedContainerBytes = 4 * 1024 * 1024;
export const desiredPath = relativePosixPath(".railguard/project.yaml");
export const lockPath = relativePosixPath(".railguard/lock.json");

export type ProjectedArtifact = Extract<ProjectedUnit, { readonly kind: "artifact" }>;

/** One repository path whose ownership a container planner turns into operations and diagnostics. */
export interface ContainerPlanContext {
  readonly snapshot: RepositorySnapshot;
  readonly path: RelativePosixPath;
  readonly previous: readonly ManagedArtifactOwnership[];
  readonly next: readonly ManagedArtifactOwnership[];
  readonly projected: ReadonlyMap<string, ProjectedArtifact>;
  readonly operations: TransactionOperation[];
  readonly diagnostics: Diagnostic[];
}

/** An observed mode satisfies the intended one; without POSIX permission bits (Windows) any does. */
export function modeSatisfied(snapshot: RepositorySnapshot, observed: number, intended: number): boolean {
  return !snapshot.posixModes || observed === intended;
}

export function invalidMarkersDiagnostic(path: RelativePosixPath, evidence: readonly string[]): Diagnostic {
  return planningDiagnostic(
    "planning.managed-section.invalid",
    path,
    evidence,
    "Managed markers are duplicate, incomplete, malformed, nested, or misplaced.",
    "Railguard cannot identify a unique owned envelope.",
  );
}

export function unsafePathDiagnostic(path: RelativePosixPath, kind: RepositoryEntry["kind"]): Diagnostic {
  return planningDiagnostic(
    "planning.path.unsafe",
    path,
    [kind],
    "A planned destination is not a regular file or directory of the expected kind.",
    "No mutation can safely target this path.",
  );
}

export function planningDiagnostic(
  code: string,
  path: RelativePosixPath | null,
  evidence: readonly string[],
  message: string,
  impact: string,
  action = "Resolve the reported collision or unsafe evidence, then generate a new plan.",
): Diagnostic {
  return Object.freeze({
    code,
    severity: "blocked",
    phase: "planning",
    subjects: Object.freeze([]),
    location: path === null ? null : Object.freeze({ path }),
    message,
    evidence: Object.freeze([...evidence].sort(compareUtf8)),
    impact,
    action,
  });
}

export function planningWarning(
  code: string,
  path: RelativePosixPath,
  evidence: readonly string[],
  message: string,
  impact: string,
): Diagnostic {
  return Object.freeze({
    code,
    severity: "warning",
    phase: "planning",
    subjects: Object.freeze([]),
    location: Object.freeze({ path }),
    message,
    evidence: Object.freeze([...evidence].sort(compareUtf8)),
    impact,
    action: "Remove retained entries manually if the empty managed directory should also disappear.",
  });
}

export function hasBlockers(diagnostics: readonly Diagnostic[]): boolean {
  return diagnostics.some(
    (diagnostic) => diagnostic.severity === "blocked" || diagnostic.severity === "failed",
  );
}
