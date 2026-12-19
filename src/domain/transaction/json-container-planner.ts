import {
  getJsonMember,
  jsonMemberDigest,
  parseJsonContainer,
  removeJsonMember,
  renderJsonContainer,
  setJsonMember,
  type JsonObject,
} from "../managed-json/managed-json.js";
import {
  ReadonlyBytes,
  compareUtf8,
  sha256,
  type Diagnostic,
  type RelativePosixPath,
} from "../shared/types.js";
import { errorMessage } from "../../shared/error-message.js";
import {
  maximumManagedContainerBytes,
  planningDiagnostic,
  unsafePathDiagnostic,
  type ContainerPlanContext,
} from "./planning-context.js";

/**
 * Rewrites a JSON object file so that only the owned members change: members no longer owned are
 * removed, owned members are set, and a member that exists without ownership blocks the plan.
 * A file left as an empty object is removed.
 */
export async function planJsonContainer(
  context: ContainerPlanContext,
  legacyPointers: readonly (readonly string[])[],
): Promise<void> {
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
      diagnostics.push(jsonContainerDiagnostic(path, [errorMessage(error)]));
      return;
    }
  }
  const parsed = parseJsonContainer(source);
  if (parsed.kind === "invalid") {
    diagnostics.push(jsonContainerDiagnostic(path, parsed.evidence));
    return;
  }
  let desired: JsonObject = legacyPointers.reduce(removeJsonMember, parsed.value);
  const owned = new Set(previous.map((artifact) => artifact.ownership_id));
  const nextIds = new Set(next.map((artifact) => artifact.ownership_id));
  for (const artifact of previous) {
    if (artifact.kind !== "json-member" || nextIds.has(artifact.ownership_id)) continue;
    desired = removeJsonMember(desired, artifact.pointer);
  }
  for (const artifact of [...next].sort((left, right) => compareUtf8(left.ownership_id, right.ownership_id))) {
    if (artifact.kind !== "json-member") continue;
    const projectedUnit = projected.get(artifact.ownership_id);
    if (projectedUnit?.intent.kind !== "json-member") {
      diagnostics.push(
        planningDiagnostic(
          "planning.projection.lock-mismatch",
          path,
          [artifact.ownership_id],
          "The portable lock has no matching JSON member projection.",
          "Regenerate the projection and lock from one catalog snapshot.",
        ),
      );
      return;
    }
    const current = getJsonMember(desired, artifact.pointer);
    if (!owned.has(artifact.ownership_id) && current !== undefined) {
      diagnostics.push(
        planningDiagnostic(
          "planning.json-member.foreign",
          path,
          [artifact.pointer.join(".")],
          `${artifact.pointer.join(".")} already exists in ${path} without Railguard ownership.`,
          "Railguard will not adopt or overwrite a foreign configuration entry; merge it manually or remove it.",
        ),
      );
      continue;
    }
    const updated = setJsonMember(desired, artifact.pointer, projectedUnit.intent.value);
    if (updated.kind === "invalid") {
      diagnostics.push(jsonContainerDiagnostic(path, updated.evidence));
      return;
    }
    desired = updated.value;
    if (jsonMemberDigest(artifact.pointer, getJsonMember(desired, artifact.pointer)) !== artifact.content_digest) {
      diagnostics.push(
        planningDiagnostic(
          "planning.projection.lock-mismatch",
          path,
          [artifact.ownership_id],
          "Rendered JSON member does not match its portable lock digest.",
          "Regenerate the projection and lock from the same snapshot.",
        ),
      );
      return;
    }
  }
  const representative = next.find((artifact) => artifact.kind === "json-member") ??
    previous.find((artifact) => artifact.kind === "json-member");
  const pointer = representative?.kind === "json-member" ? representative.pointer : legacyPointers[0];
  if (pointer === undefined) return;
  const unitId = `container.${sha256(path).slice("sha256:".length, "sha256:".length + 16)}`;
  const target = Object.freeze({ kind: "json-member" as const, path, pointer });
  if (Object.keys(desired).length === 0) {
    if (entry?.kind === "file") {
      operations.push(
        Object.freeze({
          kind: "remove-file",
          unitId,
          path,
          target,
          before: Object.freeze({ kind: "file", digest: entry.digest, mode: entry.mode }),
        }),
      );
    }
    return;
  }
  const bytes = new ReadonlyBytes(Buffer.from(renderJsonContainer(desired), "utf8"));
  if (entry?.kind === "file" && entry.digest === bytes.digest()) return;
  const projectedMode = next
    .map((artifact) => projected.get(artifact.ownership_id)?.intent)
    .find((intent) => intent?.kind === "json-member");
  operations.push(
    Object.freeze({
      kind: "write-file",
      unitId,
      path,
      target,
      bytes,
      mode: entry?.kind === "file" ? entry.mode : projectedMode?.kind === "json-member" ? projectedMode.mode : 0o644,
      before:
        entry?.kind === "file"
          ? Object.freeze({ kind: "file", digest: entry.digest, mode: entry.mode })
          : Object.freeze({ kind: "absent" }),
    }),
  );
}

export function jsonContainerDiagnostic(path: RelativePosixPath, evidence: readonly string[]): Diagnostic {
  return planningDiagnostic(
    "planning.json-member.container-invalid",
    path,
    evidence,
    `${path} is not a JSON object Railguard can update safely.`,
    "Fix the JSON file, then plan again.",
  );
}
