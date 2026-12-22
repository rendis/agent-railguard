import type { Diagnostic, RelativePosixPath } from "../shared/types.js";

export type RepositoryGateResult = Readonly<{
  kind: "ready" | "blocked";
  rootRealPath: string;
  gitCommonDirectory: string | null;
  gitDirectory: string | null;
  diagnostics: readonly Diagnostic[];
}>;

export interface RepositoryGate {
  check(root: string): Promise<RepositoryGateResult>;
  /** Reasons not to write these paths: they lie in a submodule, or Git LFS stores them. */
  checkPaths(root: string, paths: readonly RelativePosixPath[]): Promise<readonly Diagnostic[]>;
}
