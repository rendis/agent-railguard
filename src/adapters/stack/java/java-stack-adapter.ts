import { posix } from "node:path";
import { XMLParser } from "fast-xml-parser";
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

const java = languageId("java");
// A settings file marks the root of a Gradle build, which may hold no build file of its own.
const settingsFiles = new Set(["settings.gradle", "settings.gradle.kts"]);
const buildMarkers = new Set(["build.gradle", "build.gradle.kts", "pom.xml", ...settingsFiles]);
const decoder = new TextDecoder("utf-8", { fatal: true });

export class JavaStackAdapter implements StackAdapter {
  public readonly id = java;

  public async assess(snapshot: RepositorySnapshot): Promise<StackAssessment> {
    const files = snapshot.entries.filter(
      (entry): entry is RepositoryFileEntry => entry.kind === "file",
    );
    const roots = new Set(
      files
        .filter((entry) => buildMarkers.has(posix.basename(entry.path)))
        .map((entry) => rootOf(entry.path)),
    );
    const diagnostics: Diagnostic[] = [];
    const contributions: StackAssessment["contributions"][number][] = [];
    const read = async (path: RelativePosixPath) => {
      try {
        return decoder.decode((await snapshot.read(path, 1024 * 1024)).bytes.copy());
      } catch {
        return null;
      }
    };
    // The builds a unit's own build reads from outside its directory: a Maven parent POM, which may
    // sit beside the module rather than above it, and the builds a Gradle settings file includes.
    const dependsOn = new Map<RelativePosixPath, RelativePosixPath[]>();
    for (const entry of files) {
      const name = posix.basename(entry.path);
      if (name !== "pom.xml" && !settingsFiles.has(name)) continue;
      const source = await read(entry.path);
      if (source === null) continue;
      const root = rootOf(entry.path);
      const targets = (name === "pom.xml" ? parentPoms(source) : includedBuilds(source))
        .map((path) => posix.normalize(posix.join(root, path)).replace(/\/$/u, "") || ".")
        .map((path) => (roots.has(path as RelativePosixPath) ? path : posix.dirname(path)) as RelativePosixPath)
        // A build above the unit already reaches it through the files it inherits; depending on that
        // whole directory would re-run the unit for its documentation and its other code.
        .filter((target) => target !== root && roots.has(target) && target !== "." && !root.startsWith(`${target}/`));
      if (targets.length > 0) dependsOn.set(root, [...(dependsOn.get(root) ?? []), ...targets]);
    }
    for (const root of [...roots].sort(compareUtf8)) {
      const atRoot = files.filter((entry) => rootOf(entry.path) === root);
      const manifests = atRoot
        .filter((entry) => buildMarkers.has(posix.basename(entry.path)))
        .map((entry) => entry.path)
        .sort(compareUtf8);
      const systems = new Set(
        manifests.map((path) => (posix.basename(path) === "pom.xml" ? "maven" : "gradle")),
      );
      if (systems.size > 1) diagnostics.push(ambiguousBuild(manifests));
      const wrappers = atRoot
        .filter((entry) => ["gradlew", "mvnw"].includes(posix.basename(entry.path)))
        .map((entry) => entry.path)
        .sort(compareUtf8);
      contributions.push(
        Object.freeze({
          root,
          language: java,
          manifests: Object.freeze(manifests),
          evidence: Object.freeze([
            ...manifests.map((path) =>
              Object.freeze({
                kind: "manifest" as const,
                path,
                detail: posix.basename(path) === "pom.xml" ? "Maven build" : settingsFiles.has(posix.basename(path)) ? "Gradle settings" : "Gradle build",
              }),
            ),
            ...wrappers.map((path) =>
              Object.freeze({
                kind: "manifest" as const,
                path,
                detail: "build wrapper",
              }),
            ),
          ]),
          nativeTasks: Object.freeze([]),
          ...(dependsOn.has(root) ? { dependsOn: Object.freeze([...new Set(dependsOn.get(root))].sort(compareUtf8)) } : {}),
        }),
      );
    }
    return Object.freeze({
      contributions: Object.freeze(contributions),
      diagnostics: Object.freeze(diagnostics.sort(compareDiagnostics)),
    });
  }
}

/** Where a POM's parent sits: its `relativePath`, a POM or its directory, `../pom.xml` when it names none. */
function parentPoms(source: string): string[] {
  let parent: unknown;
  try {
    parent = (new XMLParser({ parseTagValue: false }).parse(source) as { project?: { parent?: unknown } }).project?.parent;
  } catch {
    return [];
  }
  if (parent === null || typeof parent !== "object") return [];
  const path = (parent as { relativePath?: unknown }).relativePath;
  if (path === undefined) return ["../pom.xml"];
  return typeof path === "string" && path.trim() !== "" ? [path.trim()] : [];
}

/** The builds a settings file includes by a literal path: `includeBuild("../lib")`, `includeBuild 'build-logic'`. */
function includedBuilds(source: string): string[] {
  return [...source.matchAll(/\bincludeBuild\s*\(?\s*(?:file\s*\(\s*)?["']([^"'$\n]+)["']/gu)].map((match) => match[1]!);
}

function rootOf(path: RelativePosixPath): RelativePosixPath {
  const root = posix.dirname(path);
  return relativePosixPath(root, { allowRoot: root === "." });
}

function ambiguousBuild(manifests: readonly RelativePosixPath[]): Diagnostic {
  return Object.freeze({
    code: "stack.java.build-systems-ambiguous",
    severity: "warning",
    phase: "assessment",
    subjects: Object.freeze([]),
    location: Object.freeze({ path: manifests[0] ?? relativePosixPath("pom.xml") }),
    message: "Maven and Gradle markers coexist at the same Java root.",
    evidence: Object.freeze([...manifests]),
    impact: "Railguard reports both build systems and does not execute or choose either one.",
    action: "Select the intended project verification profile explicitly when one is available.",
  });
}
