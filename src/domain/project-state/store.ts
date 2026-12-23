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
  /** Absolute path of `.railguard/repositories`, for the exceptions of single repositories and shared tool configuration. */
  readonly directory: string;
  readonly desired: DesiredStateResult;
}

export interface PolicyReview {
  /** Why the policy in this directory's `.railguard` is not the reviewed one, with how to solve it; null when it is. */
  unreviewed(directory: string): Promise<string | null>;
}

export interface ProjectStateReader {
  /** The nearest shared policy above a repository that has none of its own. */
  loadShared(root: string, catalog: CatalogSnapshot): Promise<SharedPolicy | null>;
  loadDesired(root: string, catalog: CatalogSnapshot): Promise<StoredDesiredResult>;
  loadLock(root: string, context: LockDecodeContext): Promise<StoredLockResult>;
}
