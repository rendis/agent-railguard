import {
  modeSatisfied,
  planningDiagnostic,
  unsafePathDiagnostic,
  type ContainerPlanContext,
} from "./planning-context.js";

export function planWholeArtifact(context: ContainerPlanContext): void {
  const { snapshot, path, previous, next, projected, operations, diagnostics } = context;
  const oldArtifacts = previous.filter((artifact) => artifact.kind === "file" || artifact.kind === "symlink");
  const newArtifacts = next.filter((artifact) => artifact.kind === "file" || artifact.kind === "symlink");
  if (oldArtifacts.length > 1 || newArtifacts.length > 1) {
    diagnostics.push(
      planningDiagnostic(
        "planning.path.ownership-conflict",
        path,
        [...oldArtifacts, ...newArtifacts].map((artifact) => artifact.ownership_id),
        "More than one whole-artifact owner targets the same path.",
        "Each whole-artifact destination must have exactly one owner.",
      ),
    );
    return;
  }
  const entry = snapshot.entries.find((candidate) => candidate.path === path);
  const oldFile = oldArtifacts[0];
  const newFile = newArtifacts[0];
  if (
    oldFile !== undefined &&
    newFile !== undefined &&
    oldFile.ownership_id !== newFile.ownership_id
  ) {
    diagnostics.push(
      planningDiagnostic(
        "planning.file.ownership-handoff",
        path,
        [oldFile.ownership_id, newFile.ownership_id],
        "A whole-file destination changed ownership identity.",
        "Railguard will not transfer exclusive ownership implicitly.",
      ),
    );
    return;
  }
  if (newFile !== undefined) {
    if (oldFile === undefined && entry !== undefined) {
      diagnostics.push(
        planningDiagnostic(
          "planning.file.foreign",
          path,
          [newFile.ownership_id],
          "A projected whole-file destination already exists without ownership.",
          "Railguard will not adopt or overwrite the foreign file.",
        ),
      );
      return;
    }
    const projectedUnit = projected.get(newFile.ownership_id);
    if (projectedUnit?.intent.kind !== newFile.kind) {
      diagnostics.push(
        planningDiagnostic(
          "planning.projection.lock-mismatch",
          path,
          [newFile.ownership_id],
        "The portable lock has no matching projected whole artifact.",
          "Regenerate the projection and lock from one catalog snapshot.",
        ),
      );
      return;
    }
    if (newFile.kind === "symlink" && projectedUnit.intent.kind === "symlink") {
      if (entry !== undefined && entry.kind !== "symlink") {
        diagnostics.push(unsafePathDiagnostic(path, entry.kind));
        return;
      }
      if (entry?.kind === "symlink" && entry.target === projectedUnit.intent.target) return;
      operations.push(
        Object.freeze({
          kind: "write-symlink",
          unitId: newFile.ownership_id,
          path,
          target: projectedUnit.intent.target,
          before: entry?.kind === "symlink"
            ? Object.freeze({ kind: "symlink" as const, target: entry.target })
            : Object.freeze({ kind: "absent" as const }),
        }),
      );
      return;
    }
    if (newFile.kind !== "file" || projectedUnit.intent.kind !== "file") return;
    if (entry !== undefined && entry.kind !== "file") {
      diagnostics.push(unsafePathDiagnostic(path, entry.kind));
      return;
    }
    const before = entry === undefined
      ? Object.freeze({ kind: "absent" as const })
      : Object.freeze({ kind: "file" as const, digest: entry.digest, mode: entry.mode });
    if (
      entry?.kind === "file" &&
      entry.digest === projectedUnit.intent.bytes.digest() &&
      modeSatisfied(snapshot, entry.mode, projectedUnit.intent.mode)
    ) {
      return;
    }
    operations.push(
      Object.freeze({
        kind: "write-file",
        unitId: newFile.ownership_id,
        path,
        target: Object.freeze({ kind: "file", path }),
        bytes: projectedUnit.intent.bytes,
        mode: projectedUnit.intent.mode,
        before,
      }),
    );
    return;
  }
  if (oldFile?.kind === "file" && entry?.kind === "file") {
    operations.push(
      Object.freeze({
        kind: "remove-file",
        unitId: oldFile.ownership_id,
        path,
        target: Object.freeze({ kind: "file", path }),
        before: Object.freeze({ kind: "file", digest: entry.digest, mode: entry.mode }),
      }),
    );
  } else if (oldFile?.kind === "symlink" && entry?.kind === "symlink") {
    operations.push(
      Object.freeze({
        kind: "remove-symlink",
        unitId: oldFile.ownership_id,
        path,
        before: Object.freeze({ kind: "symlink", target: entry.target }),
      }),
    );
  } else if (oldFile !== undefined && entry !== undefined) {
    diagnostics.push(unsafePathDiagnostic(path, entry.kind));
  }
}
