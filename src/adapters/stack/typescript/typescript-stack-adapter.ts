import { posix } from "node:path";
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
import { parseSafeJson } from "../../../shared/safe-json.js";
import { innermostRoot } from "../project-roots.js";

const typescript = languageId("typescript");
const decoder = new TextDecoder("utf-8", { fatal: true });
const tsconfigPattern = /^tsconfig(?:\.[A-Za-z0-9_-]+)?\.json$/u;
/** TypeScript that someone writes: a build also leaves declarations. */
const sourcePattern = /(?<!\.d)\.(?:ts|tsx|mts|cts)$/u;
const lockfileNames = new Set([
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
]);

export class TypeScriptStackAdapter implements StackAdapter {
  public readonly id = typescript;

  public async assess(snapshot: StackSnapshot): Promise<StackAssessment> {
    const files = snapshot.entries.filter(entry => entry.kind === "file");
    const packages = files
      .filter((entry) => posix.basename(entry.path) === "package.json")
      .sort((left, right) => compareUtf8(left.path, right.path));
    const diagnostics: Diagnostic[] = [];
    const contributions: StackAssessment["contributions"][number][] = [];
    const unreadable: UnreadableProject[] = [];
    const names = new Map<string, RelativePosixPath[]>();
    const packageRoots = packages.map(({ path }) => rootOf(path));
    const sources = new Set(files.filter(({ path }) => sourcePattern.test(path)).map(({ path }) => innermostRoot(path, packageRoots)));
    const requires = new Map<RelativePosixPath, readonly string[]>();

    for (const packageFile of packages) {
      const root = rootOf(packageFile.path);
      const atRoot = files.filter((entry) => rootOf(entry.path) === root);
      const tsconfigs = atRoot
        .filter((entry) => tsconfigPattern.test(posix.basename(entry.path)))
        .map((entry) => entry.path)
        .sort(compareUtf8);
      let packageValue: Readonly<Record<string, unknown>> | null = null;
      const invalid = (errors: readonly string[]) => {
        diagnostics.push(invalidPackage(packageFile.path, errors));
        if (tsconfigs.length > 0 || sources.has(root)) {
          unreadable.push(Object.freeze({ language: typescript, path: packageFile.path, reason: errors.join(", ") }));
        }
      };
      try {
        const source = decoder.decode((await snapshot.read(packageFile.path, 2 * 1024 * 1024)).bytes.copy());
        const parsed = parseSafeJson(source);
        if (parsed.kind === "ready") packageValue = parsed.value;
        else invalid(parsed.errors);
      } catch (error) {
        invalid([error instanceof Error ? error.message : String(error)]);
      }
      if (tsconfigs.length === 0 && !declaresTypeScript(packageValue)) continue;
      // A workspace root without a tsconfig.json of its own compiles nothing: its members are the
      // units, and a change to its shared files reaches them as an inherited change.
      const workspaceRoot = packageValue?.workspaces !== undefined || atRoot.some((entry) => posix.basename(entry.path) === "pnpm-workspace.yaml");
      if (workspaceRoot && !tsconfigs.some((path) => posix.basename(path) === "tsconfig.json")) continue;

      const lockfiles = atRoot
        .filter((entry) => lockfileNames.has(posix.basename(entry.path)))
        .map((entry) => entry.path)
        .sort(compareUtf8);
      if (lockfiles.length > 1) diagnostics.push(ambiguousLockfiles(packageFile.path, lockfiles));
      if (typeof packageValue?.name === "string") names.set(packageValue.name, [...(names.get(packageValue.name) ?? []), root]);
      requires.set(root, dependencyNames(packageValue));
      const manifests = [packageFile.path, ...tsconfigs, ...lockfiles].sort(compareUtf8);
      contributions.push(
        Object.freeze({
          root,
          language: typescript,
          manifests: Object.freeze(manifests),
          evidence: Object.freeze([
            Object.freeze({
              kind: "manifest" as const,
              path: packageFile.path,
              detail: tsconfigs.length > 0
                ? `TypeScript configuration (${tsconfigs.length})`
                : "TypeScript dependency",
            }),
            ...lockfiles.map((path) =>
              Object.freeze({
                kind: "manifest" as const,
                path,
                detail: "package-manager lockfile",
              }),
            ),
          ]),
          nativeTasks: Object.freeze([]),
        }),
      );
    }

    // A build copies the manifest beside its output. That copy has no source, and shares its name with
    // the package that does, which no workspace allows for two packages.
    const hasSource = (root: RelativePosixPath) => sources.has(root) || contributions.some((contribution) =>
      contribution.root === root && contribution.manifests.some((path) => tsconfigPattern.test(posix.basename(path))));
    const copies = new Set([...names.values()].flatMap((roots) => roots.some(hasSource) ? roots.filter((root) => !hasSource(root)) : []));
    // A workspace package depends on another by its name, whatever version range or protocol
    // (`workspace:*`, `file:`) links it, as pnpm, npm, Yarn and Bun resolve workspace packages.
    return Object.freeze({
      contributions: Object.freeze(contributions.filter(({ root }) => !copies.has(root)).map((contribution) => {
        const dependsOn = (requires.get(contribution.root) ?? []).flatMap((name) => names.get(name) ?? [])
          .filter((root) => root !== contribution.root && !copies.has(root));
        return dependsOn.length === 0 ? contribution : Object.freeze({ ...contribution, dependsOn: Object.freeze([...new Set(dependsOn)].sort(compareUtf8)) });
      })),
      diagnostics: Object.freeze(diagnostics.sort(compareDiagnostics)),
      ...(unreadable.length === 0 ? {} : { unreadable: Object.freeze(unreadable) }),
    });
  }
}

function declaresTypeScript(value: Readonly<Record<string, unknown>> | null): boolean {
  if (value === null) return false;
  return [value.dependencies, value.devDependencies, value.peerDependencies].some(
    (candidate) =>
      typeof candidate === "object" &&
      candidate !== null &&
      !Array.isArray(candidate) &&
      Object.hasOwn(candidate, "typescript"),
  );
}

function dependencyNames(manifest: Readonly<Record<string, unknown>> | null): readonly string[] {
  return ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((field) => {
    const value = manifest?.[field];
    return value !== null && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
  });
}

function rootOf(path: RelativePosixPath): RelativePosixPath {
  const root = posix.dirname(path);
  return relativePosixPath(root, { allowRoot: root === "." });
}

function invalidPackage(path: RelativePosixPath, evidence: readonly string[]): Diagnostic {
  return Object.freeze({
    code: "stack.typescript.package-invalid",
    severity: "warning",
    phase: "assessment",
    subjects: Object.freeze([]),
    location: Object.freeze({ path }),
    message: "A package.json marker could not be parsed as a bounded unique-key JSON object.",
    evidence: Object.freeze([...evidence].sort(compareUtf8)),
    impact: "TypeScript is detected only when an adjacent tsconfig supplies independent evidence.",
    action: "Correct package.json to enable complete TypeScript evidence for this root.",
  });
}

function ambiguousLockfiles(
  path: RelativePosixPath,
  lockfiles: readonly RelativePosixPath[],
): Diagnostic {
  return Object.freeze({
    code: "stack.typescript.lockfiles-ambiguous",
    severity: "info",
    phase: "assessment",
    subjects: Object.freeze([]),
    location: Object.freeze({ path }),
    message: "More than one package-manager lockfile is present at this TypeScript root.",
    evidence: Object.freeze([...lockfiles]),
    impact: "Railguard reports the ambiguity and does not select or run a package manager.",
    action: "Choose the intended package manager in the project if deterministic verification later requires it.",
  });
}
