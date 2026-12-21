import type { ReadonlyBytes, RelativePosixPath } from "../shared/types.js";

export type ArtifactOwner = string;

export type ArtifactIntent =
  | {
      readonly kind: "file";
      readonly owner: ArtifactOwner;
      readonly scopeRoot: RelativePosixPath;
      readonly path: RelativePosixPath;
      readonly bytes: ReadonlyBytes;
      readonly mode: number;
    }
  | {
      readonly kind: "managed-section";
      readonly owner: ArtifactOwner;
      readonly path: RelativePosixPath;
      readonly sectionId: string;
      readonly body: string;
      readonly mode: number;
      readonly markerStyle?: "markdown" | "hash";
    }
  | {
      readonly kind: "symlink";
      readonly owner: ArtifactOwner;
      readonly scopeRoot: RelativePosixPath;
      readonly path: RelativePosixPath;
      readonly target: string;
    }
  | {
      readonly kind: "git-config";
      readonly owner: ArtifactOwner;
      readonly path: RelativePosixPath;
      readonly key: "core.hooksPath";
      readonly value: string;
    };

export type GitConfigValue = {
  /** Omitted for a single checkout using the clone’s local configuration. */
  readonly scope?: "shared" | "worktree";
  /** Proof of activation in this scope, never inferred from the portable lock. */
  readonly ownedPath?: string;
  /** Effective Git value when it differs from the local setting. */
  readonly override?: string;
} & (
  | { readonly kind: "absent" }
  | {
      readonly kind: "value";
      readonly value: string;
      /** Absolute paths are equivalent only inside the current checkout. */
      readonly worktreeRelative?: string;
    });

/** Whether the setting names `expected`, either as is or as an absolute path into this worktree. */
export function hooksPathHolds(current: GitConfigValue, expected: string): boolean {
  return current.override === undefined && current.kind === "value" && (current.value === expected || current.worktreeRelative === expected);
}

export interface GitConfigPort {
  /** Verify and roll back the exact scope chosen at planning time, even after its keys disappear. */
  get(rootRealPath: string, key: "core.hooksPath", target?: "local" | "worktree"): Promise<GitConfigValue>;
  set(rootRealPath: string, key: "core.hooksPath", value: GitConfigValue): Promise<void>;
}
