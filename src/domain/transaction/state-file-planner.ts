import type { RepositorySnapshot } from "../repository/model.js";
import {
  ReadonlyBytes,
  compareUtf8,
  type Diagnostic,
  type RelativePosixPath,
} from "../shared/types.js";
import type { ReadyPortableLock, TransactionOperation } from "./model.js";
import {
  modeSatisfied,
  planningDiagnostic,
  planningWarning,
  unsafePathDiagnostic,
} from "./planning-context.js";

export function planStateFile(
  snapshot: RepositorySnapshot,
  path: RelativePosixPath,
  unitId: string,
  beforeBytes: ReadonlyBytes | null,
  afterBytes: ReadonlyBytes,
  operations: TransactionOperation[],
  diagnostics: Diagnostic[],
): void {
  const entry = snapshot.entries.find((candidate) => candidate.path === path);
  if (entry !== undefined && entry.kind !== "file") {
    diagnostics.push(unsafePathDiagnostic(path, entry.kind));
    return;
  }
  if (beforeBytes === null && entry !== undefined) {
    diagnostics.push(
      planningDiagnostic(
        "planning.project-state.foreign",
        path,
        [entry.digest],
        "A project state path exists without a validated durable state.",
        "Railguard will not overwrite unknown control data.",
      ),
    );
    return;
  }
  if (beforeBytes !== null && entry?.kind === "file" && entry.digest !== beforeBytes.digest()) {
    diagnostics.push(
      planningDiagnostic(
        "planning.project-state.changed",
        path,
        [entry.digest, beforeBytes.digest()],
        "Project state changed after it was loaded.",
        "Reload state and generate a new plan.",
      ),
    );
    return;
  }
  if (entry?.kind === "file" && entry.digest === afterBytes.digest() && modeSatisfied(snapshot, entry.mode, 0o644)) return;
  operations.push(
    Object.freeze({
      kind: "write-file",
      unitId,
      path,
      target: Object.freeze({ kind: "file", path }),
      bytes: afterBytes,
      mode: 0o644,
      before:
        entry?.kind === "file"
          ? Object.freeze({ kind: "file", digest: entry.digest, mode: entry.mode })
          : Object.freeze({ kind: "absent" }),
    }),
  );
}

export function planStateFileRemoval(
  snapshot: RepositorySnapshot,
  path: RelativePosixPath,
  unitId: string,
  beforeBytes: ReadonlyBytes | null,
  operations: TransactionOperation[],
  diagnostics: Diagnostic[],
): void {
  const entry = snapshot.entries.find((candidate) => candidate.path === path);
  if (entry === undefined && beforeBytes === null) return;
  if (entry === undefined && beforeBytes !== null) {
    diagnostics.push(
      planningDiagnostic(
        "planning.project-state.missing",
        path,
        [beforeBytes.digest()],
        "A validated project state file is missing before full uninstall.",
        "Railguard cannot prove a complete control-state removal.",
      ),
    );
    return;
  }
  if (entry?.kind !== "file") {
    diagnostics.push(unsafePathDiagnostic(path, entry?.kind ?? "directory"));
    return;
  }
  if (beforeBytes === null || entry.digest !== beforeBytes.digest()) {
    diagnostics.push(
      planningDiagnostic(
        "planning.project-state.changed",
        path,
        [entry.digest, beforeBytes?.digest() ?? "unowned"],
        "Project state changed after it was loaded.",
        "Full uninstall will not remove unknown control data.",
      ),
    );
    return;
  }
  operations.push(
    Object.freeze({
      kind: "remove-file",
      unitId,
      path,
      target: Object.freeze({ kind: "file", path }),
      before: Object.freeze({ kind: "file", digest: entry.digest, mode: entry.mode }),
    }),
  );
}

export function planManagedDirectories(
  snapshot: RepositorySnapshot,
  lockBefore: ReadyPortableLock | null,
  lockAfter: ReadyPortableLock | null,
  operations: TransactionOperation[],
  diagnostics: Diagnostic[],
): void {
  const entries = new Map(snapshot.entries.map((entry) => [entry.path, entry]));
  const previous = new Map(
    (lockBefore?.state.directories ?? []).map((directory) => [directory.path, directory]),
  );
  const next = new Map(
    (lockAfter?.state.directories ?? []).map((directory) => [directory.path, directory]),
  );
  const creates = [...next.values()]
    .filter((directory) => !entries.has(directory.path))
    .sort((left, right) => {
      const depth = left.path.split("/").length - right.path.split("/").length;
      return depth !== 0 ? depth : compareUtf8(left.path, right.path);
    })
    .map<TransactionOperation>((directory) =>
      Object.freeze({
        kind: "create-directory",
        unitId: directory.ownership_id,
        path: directory.path,
        mode: 0o755,
      }),
    );
  operations.unshift(...creates);

  const removedFiles = new Set(
    operations
      .filter((operation) => operation.kind === "remove-file" || operation.kind === "remove-symlink")
      .map((operation) => operation.path),
  );
  const removable = [...previous.values()]
    .filter((directory) => !next.has(directory.path))
    .sort((left, right) => {
      const depth = right.path.split("/").length - left.path.split("/").length;
      return depth !== 0 ? depth : compareUtf8(left.path, right.path);
    });
  const scheduledDirectories = new Set<RelativePosixPath>();
  for (const directory of removable) {
    const entry = entries.get(directory.path);
    if (entry === undefined) continue;
    if (entry.kind !== "directory") {
      diagnostics.push(unsafePathDiagnostic(directory.path, entry.kind));
      continue;
    }
    const foreign = snapshot.entries.filter((candidate) => {
      if (!candidate.path.startsWith(`${directory.path}/`)) return false;
      if ((candidate.kind === "file" || candidate.kind === "symlink") && removedFiles.has(candidate.path)) return false;
      if (candidate.kind === "directory" && scheduledDirectories.has(candidate.path)) return false;
      return true;
    });
    if (foreign.length > 0) {
      diagnostics.push(
        planningWarning(
          "planning.directory.not-empty",
          directory.path,
          foreign.map((candidate) => `${candidate.kind}:${candidate.path}`),
          "A previously created managed directory now contains retained entries.",
          "The directory itself will remain after its managed contents are removed.",
        ),
      );
      continue;
    }
    operations.push(
      Object.freeze({
        kind: "remove-directory",
        unitId: directory.ownership_id,
        path: directory.path,
        mode: entry.mode,
      }),
    );
    scheduledDirectories.add(directory.path);
  }
}
