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
const buildMarkers = new Set(["build.gradle", "build.gradle.kts", "pom.xml"]);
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
    for (const root of [...roots].sort(compareUtf8)) {
      const atRoot = files.filter((entry) => rootOf(entry.path) === root);
      const manifests = atRoot
        .filter((entry) => buildMarkers.has(posix.basename(entry.path)))
        .map((entry) => entry.path)
        .sort(compareUtf8);
      // A Maven aggregator (packaging pom), and a Gradle build without a src directory whose
      // projects sit below it, compile nothing: their modules are the units, and a change to their
      // files reaches them as an inherited change. Building one would build every module again.
      const prefix = root === "." ? "" : `${root}/`;
      const modules = [...roots].some((other) => other !== root && other.startsWith(prefix));
      const compiles = await Promise.all(manifests.map(async (path) =>
        posix.basename(path) === "pom.xml" ? !(await aggregates(snapshot, path)) : !modules || files.some((entry) => entry.path.startsWith(`${prefix}src/`))));
      if (!compiles.some(Boolean)) continue;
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
                detail: posix.basename(path) === "pom.xml" ? "Maven build" : "Gradle build",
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
        }),
      );
    }
    return Object.freeze({
      contributions: Object.freeze(contributions),
      diagnostics: Object.freeze(diagnostics.sort(compareDiagnostics)),
    });
  }
}

async function aggregates(snapshot: RepositorySnapshot, path: RelativePosixPath): Promise<boolean> {
  try {
    const pom = new XMLParser({ processEntities: false }).parse(decoder.decode((await snapshot.read(path, 2 * 1024 * 1024)).bytes.copy())) as { project?: { packaging?: unknown } };
    return String(pom.project?.packaging ?? "").trim() === "pom";
  } catch {
    return false;
  }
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
