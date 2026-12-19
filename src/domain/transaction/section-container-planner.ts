import {
  inspectManagedSection,
  removeManagedSection,
  renderManagedSection,
} from "../managed-section/managed-section.js";
import {
  ReadonlyBytes,
  compareUtf8,
  sha256,
} from "../shared/types.js";
import { errorMessage } from "../../shared/error-message.js";
import {
  invalidMarkersDiagnostic,
  maximumManagedContainerBytes,
  planningDiagnostic,
  unsafePathDiagnostic,
  type ContainerPlanContext,
} from "./planning-context.js";

export async function planSectionContainer(context: ContainerPlanContext): Promise<void> {
  const { snapshot, path, previous, next, projected, operations, diagnostics } = context;
  const entry = snapshot.entries.find((candidate) => candidate.path === path);
  if (entry !== undefined && entry.kind !== "file") {
    diagnostics.push(unsafePathDiagnostic(path, entry.kind));
    return;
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
      return;
    }
  }
  let desired: string = source;
  const nextIds = new Set(next.map((artifact) => artifact.ownership_id));
  for (const artifact of [...previous]
    .filter((candidate) => candidate.kind === "managed-section" && !nextIds.has(candidate.ownership_id))
    .sort((left, right) => compareUtf8(right.ownership_id, left.ownership_id))) {
    if (artifact.kind !== "managed-section") continue;
    const removed = removeManagedSection(
      desired,
      artifact.section_id,
      artifact.marker_style,
      artifact.placement,
    );
    if (removed.kind === "invalid") {
      diagnostics.push(invalidMarkersDiagnostic(path, removed.evidence));
      return;
    }
    desired = removed.text;
  }
  for (const artifact of [...next].sort((left, right) => compareUtf8(left.ownership_id, right.ownership_id))) {
    if (artifact.kind !== "managed-section") continue;
    const projectedUnit = projected.get(artifact.ownership_id);
    if (projectedUnit?.intent.kind !== "managed-section") {
      diagnostics.push(
        planningDiagnostic(
          "planning.projection.lock-mismatch",
          path,
          [artifact.ownership_id],
          "The portable lock has no matching managed-section projection.",
          "Regenerate the projection and lock from one catalog snapshot.",
        ),
      );
      return;
    }
    const rendered = renderManagedSection(
      desired,
      projectedUnit.intent.sectionId,
      projectedUnit.intent.body,
      projectedUnit.intent.markerStyle ?? "markdown",
    );
    if (rendered.kind === "invalid") {
      diagnostics.push(invalidMarkersDiagnostic(path, rendered.evidence));
      return;
    }
    desired = rendered.text;
    const inspection = inspectManagedSection(
      desired,
      artifact.section_id,
      artifact.marker_style,
      artifact.placement,
    );
    if (inspection.kind !== "present" || inspection.digest !== artifact.content_digest) {
      diagnostics.push(
        planningDiagnostic(
          "planning.projection.lock-mismatch",
          path,
          [artifact.ownership_id],
          "Rendered managed bytes do not match their portable lock digest and placement.",
          "Regenerate placement, projection, and lock from the same snapshot.",
        ),
      );
      return;
    }
  }
  const desiredBytes = new ReadonlyBytes(Buffer.from(desired, "utf8"));
  if (entry?.kind === "file" && entry.digest === desiredBytes.digest()) return;
  // A container that is already gone and would stay empty needs no operation.
  if (entry === undefined && desired.length === 0) return;
  const mechanicalId = `container.${sha256(path).slice("sha256:".length, "sha256:".length + 16)}`;
  const representative = next.find((artifact) => artifact.kind === "managed-section") ??
    previous.find((artifact) => artifact.kind === "managed-section");
  if (representative?.kind !== "managed-section") return;
  if (desired.length === 0 && entry?.kind === "file") {
    operations.push(
      Object.freeze({
        kind: "remove-file",
        unitId: mechanicalId,
        path,
        target: Object.freeze({
          kind: "managed-section",
          path,
          sectionId: representative.section_id,
        }),
        before: Object.freeze({ kind: "file", digest: entry.digest, mode: entry.mode }),
      }),
    );
    return;
  }
  const managedUnit = next
    .map((artifact) => projected.get(artifact.ownership_id))
    .find((unit) => unit?.intent.kind === "managed-section");
  const mode = entry?.kind === "file"
    ? entry.mode
    : managedUnit?.intent.kind === "managed-section"
      ? managedUnit.intent.mode
      : 0o644;
  operations.push(
    Object.freeze({
      kind: "write-file",
      unitId: mechanicalId,
      path,
      target: Object.freeze({
        kind: "managed-section",
        path,
        sectionId: representative.section_id,
      }),
      bytes: desiredBytes,
      mode,
      before:
        entry?.kind === "file"
          ? Object.freeze({ kind: "file", digest: entry.digest, mode: entry.mode })
          : Object.freeze({ kind: "absent" }),
    }),
  );
}
