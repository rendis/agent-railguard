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
    const workspaceRoots: RelativePosixPath[] = [];
    // The build roots that hold a src directory of their own: each file under a src directory
    // belongs to the nearest build root above it.
    const sourceOwners = new Set<string>();
    for (const entry of files) {
      const parts = entry.path.split("/");
      for (let depth = parts.length - 1; depth >= 0; depth -= 1) {
        const directory = depth === 0 ? "." : parts.slice(0, depth).join("/");
        if (!roots.has(directory as RelativePosixPath)) continue;
        if (parts.slice(depth, -1).includes("src")) sourceOwners.add(directory);
        break;
      }
    }
    for (const root of [...roots].sort(compareUtf8)) {
      const atRoot = files.filter((entry) => rootOf(entry.path) === root);
      const manifests = atRoot
        .filter((entry) => buildMarkers.has(posix.basename(entry.path)))
        .map((entry) => entry.path)
        .sort(compareUtf8);
      // A Maven aggregator (packaging pom; every module has a pom.xml of its own), and a Gradle
      // build whose sources all sit in projects with a build file of their own, compile nothing:
      // their modules are the units, and a change to their shared files reaches them. Building one
      // would build every module again. A Gradle build keeps a source directory no project below
      // claims, its own or a project's that settings.gradle configures without a build file.
      const holdsSources = sourceOwners.has(root);
      const modulesBelow = [...roots].some((other) => other !== root && (root === "." || other.startsWith(`${root}/`)));
      const compiles = await Promise.all(manifests.map(async (path) =>
        posix.basename(path) === "pom.xml" ? !(await aggregates(snapshot, path)) : holdsSources || !modulesBelow));
      if (!compiles.some(Boolean)) {
        workspaceRoots.push(root);
        continue;
      }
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
      ...(workspaceRoots.length === 0 ? {} : { workspaceRoots: Object.freeze(workspaceRoots) }),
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
