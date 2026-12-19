import { posix } from "node:path";
import {
  inspectManagedSection,
  removeManagedSection,
  type ManagedSectionPlacement,
} from "../managed-section/managed-section.js";
import type { ManagedArtifactOwnership } from "../ownership/model.js";
import { legacyMcpPointers } from "../managed-json/legacy-mcp-ownership.js";
import type { GitConfigPort } from "../planning/model.js";
import type { ProjectedUnit } from "../projection/model.js";
import type { RepositorySnapshot } from "../repository/model.js";
import {
  canonicalJson,
  compareDiagnostics,
  compareUtf8,
  relativePosixPath,
  sha256,
  type ComponentRef,
  type Diagnostic,
  type RelativePosixPath,
} from "../shared/types.js";
import { LockStateModule, type LockDirectoryDraft } from "../project-state/lock-state.js";
import type {
  DurableProjectPlan,
  DurableProjectPlanRequest,
  DurableProjectPlanning,
  ReadyPortableLock,
  TransactionOperation,
} from "./model.js";
import { errorMessage } from "../../shared/error-message.js";
import {
  desiredPath,
  hasBlockers,
  invalidMarkersDiagnostic,
  lockPath,
  maximumManagedContainerBytes,
  planningDiagnostic,
  unsafePathDiagnostic,
  type ContainerPlanContext,
} from "./planning-context.js";
import { planWholeArtifact } from "./whole-artifact-planner.js";
import { planSectionContainer } from "./section-container-planner.js";
import { planJsonContainer } from "./json-container-planner.js";
import { planLocalEffects } from "./local-effect-planner.js";
import {
  planManagedDirectories,
  planStateFile,
  planStateFileRemoval,
} from "./state-file-planner.js";

export class DurableProjectPlanner implements DurableProjectPlanning {
  public constructor(private readonly gitConfig: GitConfigPort) {}

  public async plan(request: DurableProjectPlanRequest): Promise<DurableProjectPlan> {
    const diagnostics: Diagnostic[] = [...(request.diagnostics ?? [])];
    const units = flattenUnits(request.projections, diagnostics);
    const placements = await derivePlacements(request.snapshot, request.lockBefore, units, diagnostics);
    if (hasBlockers(diagnostics)) return blocked(request, diagnostics);

    if (request.desiredAfter === null && request.resolution.components.length > 0) {
      diagnostics.push(
        planningDiagnostic(
          "planning.remove-all.resolution-not-empty",
          null,
          request.resolution.components.map((component) => component.ref),
          "A full uninstall must resolve an empty component closure.",
          "Portable state cannot be removed while managed components remain desired.",
        ),
      );
      return blocked(request, diagnostics);
    }
    const managedDirectories = deriveManagedDirectories(request, units, diagnostics);
    const lockAfter = request.desiredAfter === null
      ? null
      : new LockStateModule().buildFromProjections({
          desiredDigest: request.desiredAfter.digest,
          catalog: request.catalog,
          resolution: request.resolution,
          projections: request.projections,
          managedSectionPlacements: placements,
          managedDirectories,
        });
    if (lockAfter?.kind === "invalid") {
      diagnostics.push(...lockAfter.diagnostics);
      return blocked(request, diagnostics);
    }

    const operations: TransactionOperation[] = [];
    await planArtifacts(request, lockAfter, units, operations, diagnostics);
    await planLocalEffects(request, lockAfter, operations, diagnostics, this.gitConfig);
    if (request.desiredAfter === null) {
      planStateFileRemoval(
        request.snapshot,
        desiredPath,
        "state.desired",
        request.desiredBefore?.bytes ?? null,
        operations,
        diagnostics,
      );
      planStateFileRemoval(
        request.snapshot,
        lockPath,
        "state.lock",
        request.lockBefore?.bytes ?? null,
        operations,
        diagnostics,
      );
    } else {
      planStateFile(
        request.snapshot,
        desiredPath,
        "state.desired",
        request.desiredBefore?.bytes ?? null,
        request.desiredAfter.bytes,
        operations,
        diagnostics,
      );
      if (lockAfter?.kind !== "ready") throw new TypeError("Expected a generated portable lock");
      planStateFile(
        request.snapshot,
        lockPath,
        "state.lock",
        request.lockBefore?.bytes ?? null,
        lockAfter.bytes,
        operations,
        diagnostics,
      );
    }
    planManagedDirectories(request.snapshot, request.lockBefore, lockAfter, operations, diagnostics);
    if (hasBlockers(diagnostics)) return blocked(request, diagnostics);

    operations.sort(compareOperations);
    diagnostics.sort(compareDiagnostics);
    const id = sha256(
      canonicalJson({
        mode: request.mode,
        repository_fingerprint: request.snapshot.fingerprint,
        desired_before: request.desiredBefore?.digest ?? null,
        desired_after: request.desiredAfter?.digest ?? null,
        lock_before: request.lockBefore?.digest ?? null,
        lock_after: lockAfter?.digest ?? null,
        catalog: request.catalog.digest,
        operations: operations.map(operationIdentity),
      }),
    );
    return Object.freeze({
      kind: "ready",
      mode: request.mode,
      id,
      rootRealPath: request.snapshot.realRoot,
      snapshotFingerprint: request.snapshot.fingerprint,
      desiredBefore: request.desiredBefore,
      lockBefore: request.lockBefore,
      desiredAfter: request.desiredAfter,
      lockAfter,
      operations: Object.freeze(operations),
      diagnostics: Object.freeze(diagnostics),
    });
  }
}

function flattenUnits(
  projections: DurableProjectPlanRequest["projections"],
  diagnostics: Diagnostic[],
): readonly ProjectedUnit[] {
  const units = projections.flatMap((projection) => projection.units);
  const seen = new Set<string>();
  for (const unit of units) {
    if (seen.has(unit.ownershipId)) {
      diagnostics.push(
        planningDiagnostic(
          "planning.ownership.duplicate",
          null,
          [unit.ownershipId],
          "Two projections emitted the same ownership ID.",
          "No plan can be built with ambiguous ownership.",
        ),
      );
    }
    seen.add(unit.ownershipId);
  }
  return Object.freeze([...units].sort((left, right) => compareUtf8(left.ownershipId, right.ownershipId)));
}

async function derivePlacements(
  snapshot: RepositorySnapshot,
  lockBefore: ReadyPortableLock | null,
  units: readonly ProjectedUnit[],
  diagnostics: Diagnostic[],
): Promise<ReadonlyMap<string, ManagedSectionPlacement>> {
  const entries = new Map(snapshot.entries.map((entry) => [entry.path, entry]));
  const previous = new Map(
    (lockBefore?.state.artifacts ?? []).map((artifact) => [artifact.ownership_id, artifact]),
  );
  const placements = new Map<string, ManagedSectionPlacement>();
  const sectionUnits = units.filter(
    (unit): unit is Extract<ProjectedUnit, { readonly kind: "artifact" }> =>
      unit.kind === "artifact" && unit.intent.kind === "managed-section",
  );
  const paths = new Set(sectionUnits.map((unit) => unit.intent.path));
  for (const path of [...paths].sort(compareUtf8)) {
    const pathUnits = sectionUnits
      .filter((unit) => unit.intent.path === path)
      .sort((left, right) => compareUtf8(left.ownershipId, right.ownershipId));
    const entry = entries.get(path);
    if (entry !== undefined && entry.kind !== "file") {
      diagnostics.push(unsafePathDiagnostic(path, entry.kind));
      continue;
    }
    let source = "";
    if (entry?.kind === "file") {
      try {
        const read = await snapshot.read(path, maximumManagedContainerBytes);
        source = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes.copy());
      } catch (error) {
        diagnostics.push(
          planningDiagnostic(
            "planning.managed-section.unreadable",
            path,
            [errorMessage(error)],
            "A managed section container is not bounded UTF-8.",
            "Railguard cannot preserve external content safely.",
          ),
        );
        continue;
      }
    }

    let unmanaged = source;
    let valid = true;
    const previousSections = (lockBefore?.state.artifacts ?? [])
      .filter(
        (artifact): artifact is Extract<ManagedArtifactOwnership, { readonly kind: "managed-section" }> =>
          artifact.kind === "managed-section" && artifact.path === path,
      )
      .sort((left, right) => compareUtf8(right.ownership_id, left.ownership_id));
    for (const artifact of previousSections) {
      const removal = removeManagedSection(
        unmanaged,
        artifact.section_id,
        artifact.marker_style,
        artifact.placement,
      );
      if (removal.kind === "invalid") {
        diagnostics.push(invalidMarkersDiagnostic(path, removal.evidence));
        valid = false;
        break;
      }
      unmanaged = removal.text;
    }
    if (!valid) continue;

    let wholeFileAssigned = false;
    const newUnits: typeof pathUnits[number][] = [];
    for (const unit of pathUnits) {
      const intent = unit.intent;
      if (intent.kind !== "managed-section") continue;
      const prior = previous.get(unit.ownershipId);
      if (
        prior?.kind === "managed-section" &&
        prior.path === intent.path &&
        prior.section_id === intent.sectionId
      ) {
      const inspection = inspectManagedSection(
        source,
        prior.section_id,
        prior.marker_style,
        prior.placement,
      );
      if (inspection.kind === "invalid") {
          diagnostics.push(invalidMarkersDiagnostic(intent.path, inspection.evidence));
          valid = false;
        continue;
      }
        placements.set(unit.ownershipId, prior.placement);
        if (prior.placement === "whole-file") wholeFileAssigned = true;
        continue;
      }
      newUnits.push(unit);
    }
    if (!valid) continue;

    for (const unit of newUnits) {
      const intent = unit.intent;
      if (intent.kind !== "managed-section") continue;
      const inspections = (["whole-file", "append"] as const).map((candidatePlacement) =>
        inspectManagedSection(
          source,
          intent.sectionId,
          intent.markerStyle ?? "markdown",
          candidatePlacement,
        ),
      );
      if (inspections.some((inspection) => inspection.kind === "present")) {
        diagnostics.push(
          planningDiagnostic(
            "planning.managed-section.foreign",
            intent.path,
            [intent.sectionId],
            "A matching managed marker exists without portable ownership.",
            "Railguard will not adopt or overwrite the unowned block.",
          ),
        );
        continue;
      }
      const invalidInspection = inspections.find(
        (inspection) => inspection.kind === "invalid",
      );
      if (invalidInspection?.kind === "invalid") {
        diagnostics.push(invalidMarkersDiagnostic(intent.path, invalidInspection.evidence));
        continue;
      }
      const placement: ManagedSectionPlacement =
        unmanaged.length === 0 && !wholeFileAssigned ? "whole-file" : "append";
      placements.set(unit.ownershipId, placement);
      if (placement === "whole-file") wholeFileAssigned = true;
    }
  }
  return placements;
}

function deriveManagedDirectories(
  request: DurableProjectPlanRequest,
  units: readonly ProjectedUnit[],
  diagnostics: Diagnostic[],
): readonly LockDirectoryDraft[] {
  if (request.desiredAfter === null) return Object.freeze([]);
  const entries = new Map(request.snapshot.entries.map((entry) => [entry.path, entry]));
  const previous = new Map(
    (request.lockBefore?.state.directories ?? []).map((directory) => [directory.path, directory]),
  );
  const sourcesByPath = new Map<RelativePosixPath, Set<ComponentRef>>();
  const addAncestors = (path: RelativePosixPath, sources: readonly ComponentRef[]) => {
    let current = posix.dirname(path);
    while (current !== ".") {
      const directory = relativePosixPath(current);
      const values = sourcesByPath.get(directory) ?? new Set();
      for (const source of sources) values.add(source);
      sourcesByPath.set(directory, values);
      current = posix.dirname(current);
    }
  };
  for (const unit of units) {
    if (unit.kind === "artifact") addAncestors(unit.intent.path, unit.sources);
  }
  const stateSources = request.resolution.components.map((component) => component.ref);
  addAncestors(desiredPath, stateSources);
  addAncestors(lockPath, stateSources);

  const directories: LockDirectoryDraft[] = [];
  for (const path of [...sourcesByPath.keys()].sort(compareUtf8)) {
    const entry = entries.get(path);
    if (entry !== undefined && entry.kind !== "directory") {
      diagnostics.push(unsafePathDiagnostic(path, entry.kind));
      continue;
    }
    const prior = previous.get(path);
    if (entry !== undefined && prior === undefined) {
      // Existing directories are usable containers but remain user-owned.
      continue;
    }
    directories.push(
      Object.freeze({
        ownershipId:
          prior?.ownership_id ??
          `directory.${sha256(path).slice("sha256:".length, "sha256:".length + 16)}`,
        path,
        sources: Object.freeze([...sourcesByPath.get(path)!].sort(compareUtf8)),
      }),
    );
  }
  return Object.freeze(directories);
}

async function planArtifacts(
  request: DurableProjectPlanRequest,
  lockAfter: ReadyPortableLock | null,
  units: readonly ProjectedUnit[],
  operations: TransactionOperation[],
  diagnostics: Diagnostic[],
): Promise<void> {
  const previousArtifacts = request.lockBefore?.state.artifacts ?? [];
  const nextArtifacts = lockAfter?.state.artifacts ?? [];
  const projectedArtifacts = new Map(
    units
      .filter((unit): unit is Extract<ProjectedUnit, { readonly kind: "artifact" }> => unit.kind === "artifact")
      .map((unit) => [unit.ownershipId, unit]),
  );
  const paths = new Set([...previousArtifacts, ...nextArtifacts].map((artifact) => artifact.path));
  for (const path of [...paths].sort(compareUtf8)) {
    const previous = previousArtifacts.filter((artifact) => artifact.path === path);
    const next = nextArtifacts.filter((artifact) => artifact.path === path);
    const legacyPointers = next.every((artifact) => artifact.kind === "json-member")
      ? legacyMcpPointers(previous)
      : null;
    const all = legacyPointers === null ? [...previous, ...next] : next;
    const containerKinds = new Set(
      all.map((artifact) =>
        artifact.kind === "managed-section" || artifact.kind === "json-member" ? artifact.kind : "whole",
      ),
    );
    if (legacyPointers !== null) containerKinds.add("json-member");
    if (containerKinds.size > 1) {
      diagnostics.push(
        planningDiagnostic(
          "planning.path.ownership-conflict",
          path,
          all.map((artifact) => artifact.ownership_id),
          "A path mixes whole-file, managed-section or JSON member ownership.",
          "No deterministic ownership boundary exists for this path.",
        ),
      );
      continue;
    }
    const context: ContainerPlanContext = {
      snapshot: request.snapshot,
      path,
      previous,
      next,
      projected: projectedArtifacts,
      operations,
      diagnostics,
    };
    if (containerKinds.has("json-member")) {
      await planJsonContainer(context, legacyPointers ?? []);
    } else if (containerKinds.has("whole")) {
      planWholeArtifact(context);
    } else {
      await planSectionContainer(context);
    }
  }
}

function compareOperations(left: TransactionOperation, right: TransactionOperation): number {
  const rank = (operation: TransactionOperation): number => {
    if (operation.kind === "create-directory") return 0;
    if (operation.kind === "write-file" || operation.kind === "remove-file" || operation.kind === "write-symlink" || operation.kind === "remove-symlink") {
      if (operation.path === desiredPath) return 2;
      if (operation.path === lockPath) return 3;
      return 1;
    }
    if (operation.kind === "configure-git") return 4;
    return 5;
  };
  const difference = rank(left) - rank(right);
  if (difference !== 0) return difference;
  if (left.kind === "create-directory" && right.kind === "create-directory") {
    const depth = left.path.split("/").length - right.path.split("/").length;
    if (depth !== 0) return depth;
  }
  if (left.kind === "remove-directory" && right.kind === "remove-directory") {
    const depth = right.path.split("/").length - left.path.split("/").length;
    if (depth !== 0) return depth;
  }
  return compareUtf8(`${left.path}\0${left.unitId}`, `${right.path}\0${right.unitId}`);
}

function operationIdentity(operation: TransactionOperation): unknown {
  if (operation.kind === "create-directory" || operation.kind === "remove-directory") {
    return { kind: operation.kind, unit_id: operation.unitId, path: operation.path, mode: operation.mode };
  }
  if (operation.kind === "configure-git") {
    return {
      kind: operation.kind,
      unit_id: operation.unitId,
      key: operation.key,
      value_digest: operation.value === null ? null : sha256(operation.value),
      before: operation.before.kind === "absent" ? null : sha256(operation.before.value),
    };
  }
  return {
    kind: operation.kind,
    unit_id: operation.unitId,
    path: operation.path,
    before: operation.before,
    after:
      operation.kind === "write-file"
        ? { digest: operation.bytes.digest(), mode: operation.mode }
        : operation.kind === "write-symlink"
          ? { target: operation.target }
        : null,
  };
}

function blocked(
  request: DurableProjectPlanRequest,
  diagnostics: readonly Diagnostic[],
): Extract<DurableProjectPlan, { readonly kind: "blocked" }> {
  const sorted = [...diagnostics].sort(compareDiagnostics);
  const first = sorted[0];
  if (first === undefined) throw new Error("A blocked plan requires a diagnostic");
  return Object.freeze({
    kind: "blocked",
    mode: request.mode,
    rootRealPath: request.snapshot.realRoot,
    snapshotFingerprint: request.snapshot.fingerprint,
    diagnostics: Object.freeze([first, ...sorted.slice(1)]) as readonly [
      Diagnostic,
      ...Diagnostic[],
    ],
  });
}
