import type { LanguageId } from "../domain/shared/types.js";

export interface RepositoryBelow {
  /** Relative to the folder, with `/` separators. */
  readonly path: string;
  readonly languages: readonly LanguageId[];
  /** Whether the folder's own Git ignores it. */
  readonly ignored: boolean;
}

/** What is around a folder, to offer only the configurations that make sense in it. */
export interface Surroundings {
  /** Why nothing can be configured in this folder and what to do, or null when it is the root of a repository. */
  readonly obstacle: string | null;
  /** The nearest directory above that already configures the repositories below it. */
  readonly above: string | null;
  readonly below: readonly RepositoryBelow[];
}
