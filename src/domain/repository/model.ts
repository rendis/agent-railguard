import type {
  Diagnostic,
  LanguageId,
  ProjectUnitId,
  ReadonlyBytes,
  RelativePosixPath,
  Sha256Digest,
} from "../shared/types.js";

export interface RepositoryFileEntry {
  readonly kind: "file";
  readonly path: RelativePosixPath;
  readonly mode: number;
  readonly size: number;
  readonly digest: Sha256Digest;
}

export interface RepositoryDirectoryEntry {
  readonly kind: "directory";
  readonly path: RelativePosixPath;
  readonly mode: number;
}

export interface RepositorySymlinkEntry {
  readonly kind: "symlink";
  readonly path: RelativePosixPath;
  readonly target: string;
  readonly resolvedPath: string | null;
  readonly escapesRoot: boolean;
}

export type RepositoryEntry =
  | RepositoryFileEntry
  | RepositoryDirectoryEntry
  | RepositorySymlinkEntry;

export interface SnapshotRead {
  readonly path: RelativePosixPath;
  readonly mode: number;
  readonly digest: Sha256Digest;
  readonly bytes: ReadonlyBytes;
}

export interface RepositorySnapshot {
  readonly logicalRoot: string;
  readonly realRoot: string;
  readonly fingerprint: Sha256Digest;
  readonly entries: readonly RepositoryEntry[];
  /** Whether file modes carry POSIX permission bits; Windows file systems have no executable bit. */
  readonly posixModes: boolean;
  read(path: RelativePosixPath, maxBytes: number): Promise<SnapshotRead>;
}

/** Stack detection needs file names and bounded manifest reads, not the contents of every source file. */
export interface StackSnapshot {
  readonly realRoot: string;
  readonly entries: readonly Pick<RepositoryEntry, "kind" | "path">[];
  read(path: RelativePosixPath, maxBytes: number): Promise<Pick<SnapshotRead, "bytes">>;
}

export interface RepositoryInventory {
  stackSnapshot(root: string, staged: boolean): Promise<StackSnapshot>;
  snapshot(root: string): Promise<RepositorySnapshot>;
}

export interface StackEvidence {
  readonly kind: "manifest";
  readonly path: RelativePosixPath;
  readonly detail: string;
}

export interface NativeTaskFact {
  readonly id: string;
  readonly command: string;
  readonly source: RelativePosixPath;
}

export interface ProjectUnitContribution {
  readonly root: RelativePosixPath;
  readonly language: LanguageId;
  readonly manifests: readonly RelativePosixPath[];
  readonly evidence: readonly StackEvidence[];
  readonly nativeTasks: readonly NativeTaskFact[];
  /** Roots of the other units whose packages this unit's manifest depends on. */
  readonly dependsOn?: readonly RelativePosixPath[];
}

/** A manifest beside source of its language that could not be read, so its project is unknown. */
export interface UnreadableProject {
  readonly language: LanguageId;
  readonly path: RelativePosixPath;
  readonly reason: string;
}

export interface StackAssessment {
  readonly contributions: readonly ProjectUnitContribution[];
  readonly diagnostics: readonly Diagnostic[];
  readonly unreadable?: readonly UnreadableProject[];
}

export interface StackAdapter {
  readonly id: LanguageId;
  assess(snapshot: StackSnapshot): Promise<StackAssessment>;
}

export interface ProjectUnit {
  readonly id: ProjectUnitId;
  readonly root: RelativePosixPath;
  readonly languages: readonly LanguageId[];
  readonly manifests: readonly RelativePosixPath[];
  readonly evidence: readonly StackEvidence[];
  readonly nativeTasks: readonly NativeTaskFact[];
  readonly dependsOn?: readonly RelativePosixPath[];
}

export interface StackDiscovery {
  readonly projectUnits: readonly ProjectUnit[];
  readonly diagnostics: readonly Diagnostic[];
  readonly unreadable: readonly UnreadableProject[];
}

export interface RepositoryAssessmentResult extends StackDiscovery {
  readonly snapshotFingerprint: Sha256Digest;
}

export interface RepositoryAssessment {
  detect(snapshot: StackSnapshot): Promise<StackDiscovery>;
  assess(snapshot: RepositorySnapshot): Promise<RepositoryAssessmentResult>;
}
