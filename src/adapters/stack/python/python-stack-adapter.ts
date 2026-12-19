import { posix } from "node:path";
import { parse } from "smol-toml";
import type {
  RepositoryFileEntry,
  RepositorySnapshot,
  StackAdapter,
  StackAssessment,
} from "../../../domain/repository/model.js";
import {
  compareDiagnostics,
  compareUtf8,
  languageId,
  relativePosixPath,
  type Diagnostic,
  type RelativePosixPath,
} from "../../../domain/shared/types.js";

const python = languageId("python");
const decoder = new TextDecoder("utf-8", { fatal: true });
const requirementsPattern = /^requirements(?:[-_.][A-Za-z0-9._-]+)?\.txt$/u;

export class PythonStackAdapter implements StackAdapter {
  public readonly id = python;

  public async assess(snapshot: RepositorySnapshot): Promise<StackAssessment> {
    const files = snapshot.entries.filter(
      (entry): entry is RepositoryFileEntry => entry.kind === "file",
    );
    const pyprojects = files.filter((entry) => posix.basename(entry.path) === "pyproject.toml");
    const requirementFiles = files.filter((entry) => requirementsPattern.test(posix.basename(entry.path)));
    const roots = new Set<RelativePosixPath>();
    for (const entry of pyprojects) roots.add(rootOf(entry.path));
    for (const entry of requirementFiles) roots.add(rootOf(entry.path));

    const diagnostics: Diagnostic[] = [];
    const contributions: StackAssessment["contributions"][number][] = [];
    const names = new Map<string, RelativePosixPath>();
    const requires = new Map<RelativePosixPath, readonly string[]>();
    for (const root of [...roots].sort(compareUtf8)) {
      const pyproject = pyprojects.find((entry) => rootOf(entry.path) === root);
      if (pyproject !== undefined) {
        let source: string;
        try {
          source = decoder.decode((await snapshot.read(pyproject.path, 1024 * 1024)).bytes.copy());
          if (source.trim().length === 0) throw new Error("pyproject.toml is empty");
        } catch (error) {
          diagnostics.push(invalidMarker(pyproject.path, error));
          continue;
        }
        const metadata = projectMetadata(source);
        // A uv workspace root without a project of its own holds no package: its members are the
        // units, and a change to its shared files reaches them as an inherited change.
        if (metadata?.virtual === true && !requirementFiles.some((entry) => rootOf(entry.path) === root)) continue;
        if (metadata?.name !== undefined) names.set(metadata.name, root);
        requires.set(root, metadata?.requires ?? []);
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
    // A project depends on a sibling by its normalized name (PEP 503), whatever source links it:
    // a uv workspace member, a path dependency or an editable install.
    return Object.freeze({
      contributions: Object.freeze(contributions.map((contribution) => {
        const dependsOn = (requires.get(contribution.root) ?? []).flatMap((name) => names.get(name) ?? []).filter((root) => root !== contribution.root);
        return dependsOn.length === 0 ? contribution : Object.freeze({ ...contribution, dependsOn: Object.freeze([...new Set(dependsOn)].sort(compareUtf8)) });
      })),
      diagnostics: Object.freeze(diagnostics.sort(compareDiagnostics)),
    });
  }
}

/**
 * A pyproject's normalized project name and the names of its requirements (dependencies, optional
 * dependencies and PEP 735 dependency groups); null when it is not valid TOML.
 */
function projectMetadata(source: string): { name?: string; requires: string[]; virtual: boolean } | null {
  let document: Record<string, unknown>;
  try {
    document = parse(source);
  } catch {
    return null;
  }
  const table = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
  const project = table(document.project);
  const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
  const requirements = [
    ...strings(project.dependencies),
    ...Object.values(table(project["optional-dependencies"])).flatMap(strings),
    ...Object.values(table(document["dependency-groups"])).flatMap(strings),
  ];
  const requires = requirements.flatMap((requirement) => {
    const name = /^\s*([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)/u.exec(requirement)?.[1];
    return name === undefined ? [] : [normalized(name)];
  });
  return {
    ...(typeof project.name === "string" ? { name: normalized(project.name) } : {}),
    requires,
    virtual: document.project === undefined && table(table(document.tool).uv).workspace !== undefined,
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
    message: "A pyproject.toml marker could not be read as bounded UTF-8.",
    evidence: Object.freeze([error instanceof Error ? error.message : String(error)]),
    impact: "That Python root is omitted from recommendations; manual selection remains available.",
    action: "Correct the project marker to enable Python recommendations for this root.",
  });
}
