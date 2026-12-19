import { posix } from "node:path";
import type {
  RepositoryFileEntry,
  RepositorySnapshot,
  StackAdapter,
  StackAssessment,
} from "../../../domain/repository/model.js";
import { compareUtf8, languageId, relativePosixPath, type RelativePosixPath } from "../../../domain/shared/types.js";

const rust = languageId("rust");
const manifestNames = new Set(["Cargo.toml", "Cargo.lock"]);

/** Each directory with a Cargo.toml is a Rust root; its Cargo.lock is evidence too. */
export class RustStackAdapter implements StackAdapter {
  public readonly id = rust;

  public assess(snapshot: RepositorySnapshot): Promise<StackAssessment> {
    const files = snapshot.entries.filter((entry): entry is RepositoryFileEntry => entry.kind === "file");
    const roots = new Set(files.filter((entry) => posix.basename(entry.path) === "Cargo.toml").map((entry) => rootOf(entry.path)));
    const contributions = [...roots].sort(compareUtf8).map((root) => {
      const manifests = files
        .filter((entry) => rootOf(entry.path) === root && manifestNames.has(posix.basename(entry.path)))
        .map((entry) => entry.path)
        .sort(compareUtf8);
      return Object.freeze({
        root,
        language: rust,
        manifests: Object.freeze(manifests),
        evidence: Object.freeze(manifests.map((path) => Object.freeze({
          kind: "manifest" as const,
          path,
          detail: posix.basename(path) === "Cargo.toml" ? "Cargo manifest" : "Cargo lockfile",
        }))),
        nativeTasks: Object.freeze([]),
      });
    });
    return Promise.resolve(Object.freeze({ contributions: Object.freeze(contributions), diagnostics: Object.freeze([]) }));
  }
}

function rootOf(path: RelativePosixPath): RelativePosixPath {
  const root = posix.dirname(path);
  return relativePosixPath(root, { allowRoot: root === "." });
}
