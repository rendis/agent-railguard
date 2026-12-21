import {
  inspectManagedSection,
} from "../managed-section/managed-section.js";
import type {
  ManagedArtifactOwnership,
  ManagedDirectoryOwnership,
  ManagedGitConfigOwnership,
  PortableOwnershipState,
} from "../ownership/model.js";
import { hooksPathHolds, type GitConfigPort } from "../planning/model.js";
import type { RepositoryEntry, RepositorySnapshot } from "../repository/model.js";
import {
  compareDiagnostics,
  compareUtf8,
  sha256,
  type ComponentRef,
  type Diagnostic,
  type RelativePosixPath,
  type Sha256Digest,
} from "../shared/types.js";
import type {
  ObservedManagedUnit,
  ObservedProjectState,
  ProjectObserver,
} from "./model.js";
import { errorMessage } from "../../shared/error-message.js";

const maximumManagedContainerBytes = 4 * 1024 * 1024;

export class DefaultProjectObserver implements ProjectObserver {
  public constructor(private readonly gitConfig: GitConfigPort) {}

  public async observe(
    snapshot: RepositorySnapshot,
    lock: PortableOwnershipState,
  ): Promise<ObservedProjectState> {
    const entries = new Map(snapshot.entries.map((entry) => [entry.path, entry]));
    const diagnostics: Diagnostic[] = [];
    const units: ObservedManagedUnit[] = [];

    for (const directory of lock.directories) {
      units.push(observeDirectory(directory, entries.get(directory.path), diagnostics));
    }
    for (const artifact of lock.artifacts) {
      const observed = artifact.kind === "file"
        ? observeFile(artifact, entries.get(artifact.path), diagnostics, snapshot.posixModes)
        : artifact.kind === "symlink"
          ? observeSymlink(artifact, entries.get(artifact.path), diagnostics)
          : await observeSection(snapshot, artifact, entries.get(artifact.path), diagnostics);
      units.push(observed);
    }
    for (const effect of lock.local_effects) {
      units.push(await this.#observeGitConfig(snapshot.realRoot, effect, diagnostics));
    }

    units.sort((left, right) => compareUtf8(left.ownershipId, right.ownershipId));
    diagnostics.sort(compareDiagnostics);
    return Object.freeze({
      snapshotFingerprint: snapshot.fingerprint,
      units: Object.freeze(units),
      diagnostics: Object.freeze(diagnostics),
    });
  }

  async #observeGitConfig(
    rootRealPath: string,
    effect: ManagedGitConfigOwnership,
    diagnostics: Diagnostic[],
  ): Promise<ObservedManagedUnit> {
    const expectedDigest = sha256(effect.expected_value);
    try {
      const current = await this.gitConfig.get(rootRealPath, effect.key);
      if (current.ownedPath !== undefined && current.ownedPath !== effect.expected_value) {
        diagnostics.push(gitConfigDiagnostic({
          code: "observation.git-config.ownership",
          severity: "blocked",
          subjects: effect.sources,
          evidence: [current.ownedPath, effect.expected_value],
          message: "The local Railguard ownership marker disagrees with the installed gate.",
          impact: "Railguard cannot safely change the hooks path.",
          action: "Inspect git config --show-origin --get railguard.hooksPath and resolve the conflict.",
        }));
        return unit(effect.effect_id, "git-config", "drifted", expectedDigest, sha256(current.ownedPath));
      }
      if (current.kind === "absent" || !hooksPathHolds(current, effect.expected_value)) {
        const value = current.override ?? (current.kind === "value" ? current.value : undefined);
        if (value === undefined) return unit(effect.effect_id, "git-config", "missing", expectedDigest, null);
        diagnostics.push(gitConfigDiagnostic({
          code: current.override === undefined ? "observation.git-config.drift" : "observation.git-config.override",
          severity: "blocked",
          subjects: effect.sources,
          evidence: [value, effect.expected_value],
          message: `The local and effective ${effect.key} must both select this checkout's hooks.`,
          impact: "Railguard cannot verify activation of the managed hooks.",
          action: "Inspect git config --show-origin --get core.hooksPath and resolve the conflict.",
        }));
        return unit(effect.effect_id, "git-config", "drifted", expectedDigest, sha256(value));
      }
      const value = current.value;
      if (value !== effect.expected_value && current.scope === undefined) {
        diagnostics.push(absoluteHooksPathDiagnostic(effect, value, current.ownedPath !== undefined));
      }
      if (current.scope === "shared") diagnostics.push(sharedHooksPathDiagnostic(effect, value));
      return unit(effect.effect_id, "git-config", "clean", expectedDigest, sha256(value));
    } catch (error) {
      diagnostics.push(
        observationDiagnostic({
          code: "observation.git-config.unavailable",
          path: null,
          subjects: effect.sources,
          evidence: [errorMessage(error)],
          message: `Git config ${effect.key} could not be observed.`,
          impact: "Railguard cannot classify the local effect as installed or missing.",
          action: "Restore repository-local Git config access and run status again.",
        }),
      );
      return unit(effect.effect_id, "git-config", "unknown", expectedDigest, null);
    }
  }
}

function observeSymlink(
  artifact: Extract<ManagedArtifactOwnership, { readonly kind: "symlink" }>,
  entry: RepositoryEntry | undefined,
  diagnostics: Diagnostic[],
): ObservedManagedUnit {
  if (entry === undefined) return unit(artifact.ownership_id, "symlink", "missing", artifact.content_digest, null);
  if (entry.kind !== "symlink" || entry.escapesRoot || entry.resolvedPath === null) {
    diagnostics.push(unsafeEntryDiagnostic(artifact, entry));
    return unit(artifact.ownership_id, "symlink", "unknown", artifact.content_digest, null);
  }
  const observedDigest = sha256(entry.target);
  return unit(
    artifact.ownership_id,
    "symlink",
    entry.target === artifact.link_target ? "clean" : "drifted",
    artifact.content_digest,
    observedDigest,
  );
}

function observeDirectory(
  directory: ManagedDirectoryOwnership,
  entry: RepositoryEntry | undefined,
  diagnostics: Diagnostic[],
): ObservedManagedUnit {
  const expectedDigest = sha256("directory");
  if (entry === undefined) {
    return unit(directory.ownership_id, "directory", "missing", expectedDigest, null);
  }
  if (entry.kind !== "directory") {
    diagnostics.push(
      observationDiagnostic({
        code: "observation.directory.unsafe",
        path: directory.path,
        subjects: directory.sources,
        evidence: [entry.kind],
        message: "A managed directory path has an unsafe filesystem type.",
        impact: "Railguard cannot prove its directory ownership safely.",
        action: "Restore the project-local directory and run status again.",
      }),
    );
    return unit(directory.ownership_id, "directory", "unknown", expectedDigest, null);
  }
  return unit(directory.ownership_id, "directory", "clean", expectedDigest, expectedDigest);
}

function observeFile(
  artifact: Extract<ManagedArtifactOwnership, { readonly kind: "file" }>,
  entry: RepositoryEntry | undefined,
  diagnostics: Diagnostic[],
  posixModes: boolean,
): ObservedManagedUnit {
  if (entry === undefined) {
    return unit(artifact.ownership_id, "file", "missing", artifact.content_digest, null);
  }
  if (entry.kind !== "file") {
    diagnostics.push(unsafeEntryDiagnostic(artifact, entry));
    return unit(artifact.ownership_id, "file", "unknown", artifact.content_digest, null);
  }
  // Without permission bits (Windows) the executable bit cannot drift.
  const executable = (entry.mode & 0o111) !== 0;
  const expectedExecutable = posixModes ? artifact.portable_mode === "executable" : executable;
  return unit(
    artifact.ownership_id,
    "file",
    entry.digest === artifact.content_digest && executable === expectedExecutable
      ? "clean"
      : "drifted",
    artifact.content_digest,
    entry.digest,
  );
}

async function observeSection(
  snapshot: RepositorySnapshot,
  artifact: Extract<ManagedArtifactOwnership, { readonly kind: "managed-section" }>,
  entry: RepositoryEntry | undefined,
  diagnostics: Diagnostic[],
): Promise<ObservedManagedUnit> {
  if (entry === undefined) {
    return unit(
      artifact.ownership_id,
      "managed-section",
      "missing",
      artifact.content_digest,
      null,
    );
  }
  if (entry.kind !== "file") {
    diagnostics.push(unsafeEntryDiagnostic(artifact, entry));
    return unit(
      artifact.ownership_id,
      "managed-section",
      "unknown",
      artifact.content_digest,
      null,
    );
  }

  let source: string;
  try {
    const read = await snapshot.read(artifact.path, maximumManagedContainerBytes);
    source = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes.copy());
  } catch (error) {
    diagnostics.push(
      observationDiagnostic({
        code: "observation.managed-section.unreadable",
        path: artifact.path,
        subjects: artifact.sources,
        evidence: [errorMessage(error)],
        message: "The managed section container could not be read as bounded UTF-8.",
        impact: "Railguard cannot identify its owned envelope safely.",
        action: "Restore a regular UTF-8 container below the size limit and run status again.",
      }),
    );
    return unit(
      artifact.ownership_id,
      "managed-section",
      "unknown",
      artifact.content_digest,
      null,
    );
  }

  const inspection = inspectManagedSection(
    source,
    artifact.section_id,
    artifact.marker_style,
    artifact.placement,
  );
  if (inspection.kind === "absent") {
    return unit(
      artifact.ownership_id,
      "managed-section",
      "missing",
      artifact.content_digest,
      null,
    );
  }
  if (inspection.kind === "invalid") {
    diagnostics.push(
      observationDiagnostic({
        code: "observation.managed-section.invalid",
        path: artifact.path,
        subjects: artifact.sources,
        evidence: inspection.evidence,
        message: "Managed section markers are duplicate, incomplete, malformed, or nested.",
        impact: "Railguard cannot prove a unique owned envelope.",
        action: "Repair the managed markers before applying another change.",
      }),
    );
    return unit(
      artifact.ownership_id,
      "managed-section",
      "unknown",
      artifact.content_digest,
      null,
    );
  }
  return unit(
    artifact.ownership_id,
    "managed-section",
    inspection.digest === artifact.content_digest ? "clean" : "drifted",
    artifact.content_digest,
    inspection.digest,
  );
}

function unit(
  ownershipId: string,
  kind: ObservedManagedUnit["kind"],
  status: ObservedManagedUnit["status"],
  expectedDigest: Sha256Digest,
  observedDigest: Sha256Digest | null,
): ObservedManagedUnit {
  return Object.freeze({ ownershipId, kind, status, expectedDigest, observedDigest });
}

function unsafeEntryDiagnostic(
  artifact: ManagedArtifactOwnership,
  entry: RepositoryEntry,
): Diagnostic {
  return observationDiagnostic({
    code: "observation.path.unsafe",
    path: artifact.path,
    subjects: artifact.sources,
    evidence: [entry.kind],
    message: "A locked artifact path has an unexpected filesystem type.",
    impact: "Railguard cannot observe the managed unit safely.",
    action: "Restore the expected project-local artifact and run status again.",
  });
}

function observationDiagnostic(input: {
  readonly code: string;
  readonly path: RelativePosixPath | null;
  readonly subjects: readonly ComponentRef[];
  readonly evidence: readonly string[];
  readonly message: string;
  readonly impact: string;
  readonly action: string;
}): Diagnostic {
  return Object.freeze({
    code: input.code,
    severity: "blocked",
    phase: "observation",
    subjects: Object.freeze([...input.subjects]),
    location: input.path === null ? null : Object.freeze({ path: input.path }),
    message: input.message,
    evidence: Object.freeze([...input.evidence].sort(compareUtf8)),
    impact: input.impact,
    action: input.action,
  });
}

/** A known Git configuration conflict can block readiness while preserving its drift classification. */
function gitConfigDiagnostic(input: {
  readonly severity: "info" | "blocked";
  readonly code: string;
  readonly subjects: readonly ComponentRef[];
  readonly evidence: readonly string[];
  readonly message: string;
  readonly impact: string;
  readonly action: string;
}): Diagnostic {
  return Object.freeze({
    code: input.code,
    severity: input.severity,
    phase: "reconciliation",
    subjects: Object.freeze([...input.subjects]),
    location: null,
    message: input.message,
    evidence: Object.freeze([...input.evidence].sort(compareUtf8)),
    impact: input.impact,
    action: input.action,
  });
}

function absoluteHooksPathDiagnostic(effect: ManagedGitConfigOwnership, value: string, owned: boolean): Diagnostic {
  return gitConfigDiagnostic({
    severity: "info",
    code: "observation.git-config.absolute",
    subjects: effect.sources,
    evidence: [value, effect.expected_value],
    message: `${effect.key} uses an absolute path into this checkout.`,
    impact: "It names the same hooks, but every worktree shares the setting, so all of them run the hooks of that one checkout instead of their own.",
    action: owned
      ? `Run railguard sync --yes to store ${effect.expected_value}, which each worktree resolves to its own hooks.`
      : `Review the existing hooks path and set it to ${effect.expected_value} to use each worktree’s own hooks.`,
  });
}

function sharedHooksPathDiagnostic(effect: ManagedGitConfigOwnership, value: string): Diagnostic {
  return gitConfigDiagnostic({
    severity: "info",
    code: "observation.git-config.shared",
    subjects: effect.sources,
    evidence: [value],
    message: `${effect.key} is shared by every worktree in this clone.`,
    impact: `A relative value such as ${effect.expected_value} is resolved in each worktree, so each runs its own hooks; a worktree whose branch has no ${effect.expected_value} runs none.`,
    action: "Review the hooks in each worktree. Removal leaves this shared setting in place.",
  });
}
