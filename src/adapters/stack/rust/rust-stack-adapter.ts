import { posix } from "node:path";
import type {
  RepositoryFileEntry,
  RepositorySnapshot,
  StackAdapter,
  StackAssessment,
} from "../../../domain/repository/model.js";
import { parse } from "smol-toml";
import { compareUtf8, languageId, relativePosixPath, type RelativePosixPath } from "../../../domain/shared/types.js";

const rust = languageId("rust");
const manifestNames = new Set(["Cargo.toml", "Cargo.lock"]);
const decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Each directory with a Cargo.toml is a Rust root; its Cargo.lock is evidence too. A virtual
 * manifest, a workspace with no package of its own, compiles nothing: its members are the units,
 * and a change to its shared files reaches them as an inherited change.
 */
export class RustStackAdapter implements StackAdapter {
  public readonly id = rust;

  public async assess(snapshot: RepositorySnapshot): Promise<StackAssessment> {
    const files = snapshot.entries.filter((entry): entry is RepositoryFileEntry => entry.kind === "file");
    const roots = new Set<RelativePosixPath>();
    const sharedDirectories: RelativePosixPath[] = [];
    for (const manifest of files.filter((entry) => posix.basename(entry.path) === "Cargo.toml")) {
      const root = rootOf(manifest.path);
      if (await isVirtual(snapshot, manifest.path)) sharedDirectories.push(child(root, ".cargo"));
      else roots.add(root);
    }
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
    return Object.freeze({ contributions: Object.freeze(contributions), diagnostics: Object.freeze([]), ...(sharedDirectories.length === 0 ? {} : { sharedDirectories: Object.freeze(sharedDirectories.sort(compareUtf8)) }) });
  }
}

async function isVirtual(snapshot: RepositorySnapshot, path: RelativePosixPath): Promise<boolean> {
  try {
    const manifest = parse(decoder.decode((await snapshot.read(path, 1024 * 1024)).bytes.copy()));
    return manifest.workspace !== undefined && manifest.package === undefined;
  } catch {
    return false;
  }
}

function rootOf(path: RelativePosixPath): RelativePosixPath {
  const root = posix.dirname(path);
  return relativePosixPath(root, { allowRoot: root === "." });
}

function child(root: RelativePosixPath, name: string): RelativePosixPath {
  return (root === "." ? name : `${root}/${name}`) as RelativePosixPath;
}
