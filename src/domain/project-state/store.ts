import type { CatalogSnapshot } from "../catalog/model.js";
import type {
  LockDecodeContext,
  LockStateResult,
} from "./lock-state.js";
import type { DesiredStateResult } from "./desired-state.js";

export type StoredLockResult =
  | { readonly kind: "absent" }
  | LockStateResult;

export type StoredDesiredResult =
  | { readonly kind: "absent" }
  | DesiredStateResult;

/** The policy a directory above a repository keeps for the repositories checked out under it. */
export interface SharedPolicy {
  /** Absolute path of the folder's policy. */
  readonly file: string;
  /** Absolute path of the file with what changes for this repository alone, when it has one. */
  readonly exception?: string;
  /** Absolute path where this repository's exceptions go, whether or not the file exists. The folder itself takes none. */
  readonly exceptionFile?: string;
  /** Absolute path of `.railguard/repositories`, for the exceptions of single repositories and shared tool configuration. */
  readonly directory: string;
  /** Git worktrees between the repository and that folder, which do not share a policy now. */
  readonly nearer: readonly string[];
  readonly desired: DesiredStateResult;
}

export interface PolicyReview {
  /** Why the policy in this directory's `.railguard` is not the reviewed one, with how to solve it; null when it is. */
  unreviewed(directory: string): Promise<string | null>;
  /** Why this directory, which shares no policy now, still shares one in its reviewed version; null when it does not. */
  withdrawn(directory: string): Promise<string | null>;
}

export interface ProjectStateReader {
  /** The nearest shared policy above a repository that has none of its own. */
  loadShared(root: string, catalog: CatalogSnapshot): Promise<SharedPolicy | null>;
  loadDesired(root: string, catalog: CatalogSnapshot): Promise<StoredDesiredResult>;
  loadLock(root: string, context: LockDecodeContext): Promise<StoredLockResult>;
}
