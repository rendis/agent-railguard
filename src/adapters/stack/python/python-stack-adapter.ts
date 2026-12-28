import { posix } from "node:path";
import { parse } from "smol-toml";
import type {
  StackSnapshot,
  StackAdapter,
  StackAssessment,
  UnreadableProject,
} from "../../../domain/repository/model.js";
import {
  compareDiagnostics,
  compareUtf8,
  languageId,
  relativePosixPath,
  type Diagnostic,
  type RelativePosixPath,
} from "../../../domain/shared/types.js";
import { errorMessage } from "../../../shared/error-message.js";

const python = languageId("python");
const decoder = new TextDecoder("utf-8", { fatal: true });
const requirementsPattern = /^requirements(?:[-_.][A-Za-z0-9._-]+)?\.txt$/u;

export class PythonStackAdapter implements StackAdapter {
  public readonly id = python;

  public async assess(snapshot: StackSnapshot): Promise<StackAssessment> {
    const files = snapshot.entries.filter(entry => entry.kind === "file");
    const pyprojects = files.filter((entry) => posix.basename(entry.path) === "pyproject.toml");
    const requirementFiles = files.filter((entry) => requirementsPattern.test(posix.basename(entry.path)));
    const roots = new Set<RelativePosixPath>();
    for (const entry of pyprojects) roots.add(rootOf(entry.path));
    for (const entry of requirementFiles) roots.add(rootOf(entry.path));

    const diagnostics: Diagnostic[] = [];
    const contributions: StackAssessment["contributions"][number][] = [];
    const unreadable: UnreadableProject[] = [];
    const names = new Map<string, RelativePosixPath[]>();
    const requires = new Map<RelativePosixPath, readonly string[]>();
    const nearestRoot = (path: string) => {
      const parts = path.split("/");
      for (let depth = parts.length - 1; depth >= 0; depth -= 1) {
        const directory = (depth === 0 ? "." : parts.slice(0, depth).join("/")) as RelativePosixPath;
        if (roots.has(directory)) return directory;
      }
      return undefined;
    };
    const sources = new Set(files.filter(({ path }) => path.endsWith(".py")).map(({ path }) => nearestRoot(path)));
    for (const root of [...roots].sort(compareUtf8)) {
      const pyproject = pyprojects.find((entry) => rootOf(entry.path) === root);
      if (pyproject !== undefined) {
        try {
          const source = decoder.decode((await snapshot.read(pyproject.path, 1024 * 1024)).bytes.copy());
          if (source.trim().length === 0) throw new Error("pyproject.toml is empty");
          const metadata = projectMetadata(source);
          if (metadata.name !== undefined) names.set(metadata.name, [...(names.get(metadata.name) ?? []), root]);
          requires.set(root, metadata.requires);
        } catch (error) {
          diagnostics.push(invalidMarker(pyproject.path, error));
          if (sources.has(root)) {
            unreadable.push(Object.freeze({ language: python, path: pyproject.path, reason: errorMessage(error).split("\n")[0]! }));
          }
          continue;
        }
      }
      const manifests = files
        .filter((entry) => {
          if (rootOf(entry.path) !== root) return false;
          const name = posix.basename(entry.path);
          return name === "pyproject.toml" || name === "uv.lock" || requirementsPattern.test(name);
        })
        .map((entry) => entry.path)
        .sort(compareUtf8);
      if (manifests.length === 0) continue;
      contributions.push(
        Object.freeze({
          root,
          language: python,
          manifests: Object.freeze(manifests),
          evidence: Object.freeze(
            manifests.map((path) =>
              Object.freeze({
                kind: "manifest" as const,
                path,
                detail: pythonEvidence(posix.basename(path)),
              }),
            ),
          ),
          nativeTasks: Object.freeze([]),
        }),
      );
    }
    // A project depends on a sibling by its normalized name (PEP 503), whatever source links it
    // (a uv workspace member, a Poetry path dependency), or by the path of an editable install a
    // requirements file names (`-e ../shared`).
    const editable = new Map<RelativePosixPath, RelativePosixPath[]>();
    for (const file of requirementFiles) {
      let source: string;
      try {
        source = decoder.decode((await snapshot.read(file.path, 1024 * 1024)).bytes.copy());
      } catch {
        continue;
      }
      const owner = nearestRoot(file.path);
      if (owner === undefined) continue;
      // A local path, relative to the requirements file; a URL or VCS source names no sibling.
      for (const match of source.matchAll(/^[ \t]*(?:-e|--editable)[ \t]+(?:file:)?(?![\w+.-]+:\/\/)([^\s#;\[]+)/gmu)) {
        const target = posix.normalize(posix.join(posix.dirname(file.path), match[1]!)).replace(/\/$/u, "") || ".";
        if (roots.has(target as RelativePosixPath)) editable.set(owner, [...(editable.get(owner) ?? []), target as RelativePosixPath]);
      }
    }
    return Object.freeze({
      contributions: Object.freeze(contributions.map((contribution) => {
        const dependsOn = [...(requires.get(contribution.root) ?? []).flatMap((name) => names.get(name) ?? []), ...(editable.get(contribution.root) ?? [])]
          .filter((root) => root !== contribution.root);
        return dependsOn.length === 0 ? contribution : Object.freeze({ ...contribution, dependsOn: Object.freeze([...new Set(dependsOn)].sort(compareUtf8)) });
      })),
      diagnostics: Object.freeze(diagnostics.sort(compareDiagnostics)),
      ...(unreadable.length === 0 ? {} : { unreadable: Object.freeze(unreadable) }),
    });
  }
}

/**
 * A pyproject's normalized project name and the names of its requirements (dependencies, optional
 * dependencies and PEP 735 dependency groups). It throws when the file is not valid TOML.
 */
function projectMetadata(source: string): { name?: string; requires: string[] } {
  const document: Record<string, unknown> = parse(source);
  const table = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
  const project = table(document.project);
  const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
  const tool = table(document.tool);
  const poetry = table(tool.poetry);
  const requirements = [
    ...strings(project.dependencies),
    ...Object.values(table(project["optional-dependencies"])).flatMap(strings),
    ...Object.values(table(document["dependency-groups"])).flatMap(strings),
    ...strings(table(tool.uv)["dev-dependencies"]),
  ];
  const requires = [
    ...requirements.flatMap((requirement) => {
      const name = /^\s*([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)/u.exec(requirement)?.[1];
      return name === undefined ? [] : [name];
    }),
    // Poetry names a dependency by its key, in its main table and in each group's.
    ...Object.keys(table(poetry.dependencies)),
    ...Object.values(table(poetry.group)).flatMap((group) => Object.keys(table(table(group).dependencies))),
  ].map(normalized);
  const name = typeof project.name === "string" ? project.name : typeof poetry.name === "string" ? poetry.name : undefined;
  return {
    ...(name === undefined ? {} : { name: normalized(name) }),
    requires,
  };
}

function normalized(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/gu, "-");
}

function rootOf(path: RelativePosixPath): RelativePosixPath {
  const root = posix.dirname(path);
  return relativePosixPath(root, { allowRoot: root === "." });
}

function pythonEvidence(name: string): string {
  if (name === "pyproject.toml") return "pyproject metadata";
  if (name === "uv.lock") return "uv lockfile";
  return "requirements manifest";
}

function invalidMarker(path: RelativePosixPath, error: unknown): Diagnostic {
  return Object.freeze({
    code: "stack.python.pyproject-invalid",
    severity: "warning",
    phase: "assessment",
    subjects: Object.freeze([]),
    location: Object.freeze({ path }),
    message: "A pyproject.toml marker could not be read as bounded TOML.",
    evidence: Object.freeze([error instanceof Error ? error.message : String(error)]),
    impact: "That Python root is omitted from recommendations; manual selection remains available.",
    action: "Correct the project marker to enable Python recommendations for this root.",
  });
}
