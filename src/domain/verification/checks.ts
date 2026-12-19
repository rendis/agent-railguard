export type CheckStage = "check" | "verify";

/** Lines added or modified relative to the base, or `all` for a file that is entirely new. */
export type ChangedLines = ReadonlySet<number> | "all";

/**
 * What a change touched relative to its base commit. Paths are repository-relative POSIX paths of
 * files that exist in the working tree, or in the index when `staged`; deleted paths are listed
 * separately.
 */
export interface ChangeSet {
  /** Base commit, or null when the repository has no commit to compare against. */
  readonly base: string | null;
  /** Human-readable origin of the base, for example `origin/main`. */
  readonly baseRef: string | null;
  readonly files: ReadonlyMap<string, ChangedLines>;
  readonly deleted: readonly string[];
  /** Files the change moved, by new path, with the path they had; their lines are the ones the move changed. */
  readonly renamed?: ReadonlyMap<string, string>;
  /**
   * Only what is staged for the next commit: unstaged edits and untracked files are left out and
   * file content comes from the index.
   */
  readonly staged: boolean;
}

export interface ChangeSetReader {
  read(root: string, baseRef?: string, options?: { readonly staged?: boolean }): Promise<ChangeSet>;
  /** A changed file as the change holds it, or null when it is not a readable file. */
  content(root: string, path: string, staged: boolean): Promise<Buffer | null>;
  /** A file as a revision holds it, or null when the revision has no such file. */
  show(root: string, revision: string, path: string): Promise<string | null>;
}

/** A commit of the repository checked out apart from the working tree, to judge it as it was. */
export interface RevisionCheckout {
  readonly root: string;
  release(): Promise<void>;
}

export interface RevisionCheckouts {
  /** Checks out a commit, fetching it from `origin` when the clone lacks it; null when it cannot. */
  checkout(root: string, commit: string): Promise<RevisionCheckout | null>;
}

export type CheckParams = Readonly<Record<string, string | number | boolean>>;

export interface CheckRequest {
  readonly repositoryRoot: string;
  /** Repository-relative root of the project unit being checked (`.` for the repository root). */
  readonly unitRoot: string;
  readonly params: CheckParams;
  readonly inputs: Readonly<Record<string, readonly string[]>>;
  readonly changes: ChangeSet;
  /**
   * The change touched no file of the unit but a file the unit inherits: one that sits in a
   * directory above it, such as a workspace's lockfile, root package.json or shared configuration.
   * Checks that run the unit's tools whole run anyway.
   */
  readonly inheritedChange?: boolean;
  /**
   * The repository paths of an agent's latest edit, when the check judges only them instead of the
   * whole change; `changes` then holds only those paths.
   */
  readonly paths?: readonly string[];
  /**
   * The message of the commit being made, at the `commit-msg` hook. Its `Railguard-Justify`
   * trailers count as the newest of the branch; nothing else in it does.
   */
  readonly commitMessage?: string;
  readonly signal?: AbortSignal;
}

/**
 * `failed` is a product finding about the code; `unavailable` means the check could not run
 * (missing tool or configuration) and is reported as a readiness problem, never as a pass.
 * `pending` is a finding that a commit asked a person to accept: it does not block locally and
 * fails in CI until the pull request carries that person's approval.
 */
export type CheckStatus = "passed" | "failed" | "skipped" | "unavailable" | "pending";

export interface CheckOutcome {
  readonly status: CheckStatus;
  readonly summary: string;
  readonly details: readonly string[];
  /** For `pending`: the reason the request gave for the person who is asked to accept. */
  readonly requested?: string;
  /**
   * For `failed` and `pending`: a stable key for each finding that fails the check, such as its
   * kind, path and test name, free of line numbers and commit ids. An approval of an earlier commit
   * still accepts the change when its findings are a subset of the ones that commit had. Absent
   * when a check cannot name its findings that way: then only an approval of the head counts.
   */
  readonly findings?: readonly string[];
}

export interface FullCheckRequest {
  readonly params: CheckParams;
  readonly inputs: Readonly<Record<string, readonly string[]>>;
}

/**
 * How a check judges a whole project unit: shell run from the unit root that exits 0 when it
 * passes, 1 when it finds a problem and 4 (through `unavailable`) when it cannot run; or the
 * reason the check does not judge a whole unit.
 */
export type FullCheck =
  | { readonly kind: "script"; readonly body: string }
  | { readonly kind: "skipped"; readonly reason: string };

/**
 * A check judges a change natively (`run`), where it can scope itself to changed lines, and a
 * whole unit through the shell of `full`, which the repository's verify script carries to CI.
 */
export interface CheckProvider {
  readonly kinds: readonly string[];
  run(kind: string, request: CheckRequest): Promise<CheckOutcome>;
  full(kind: string, request: FullCheckRequest): FullCheck;
}

export interface ProcessResult {
  /** Null when the process could not start or was killed. */
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface ProcessRunner {
  run(
    command: string,
    args: readonly string[],
    options: ProcessOptions,
  ): Promise<ProcessResult>;
}

export interface ProcessOptions {
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Variables set on top of the runner's environment for this command only. */
  readonly env?: Readonly<Record<string, string>>;
}

/** Paths of the change that live under a unit root, re-rooted relative to that unit. */
export function changedFilesInUnit(
  changes: ChangeSet,
  unitRoot: string,
): ReadonlyMap<string, ChangedLines> {
  const prefix = unitRoot === "." ? "" : `${unitRoot}/`;
  const files = new Map<string, ChangedLines>();
  for (const [path, lines] of changes.files) {
    if (path.startsWith(prefix)) files.set(path.slice(prefix.length), lines);
  }
  return files;
}

/**
 * The change as one unit sees it: the files of units nested inside it (a workspace member under
 * its root, say) belong to those units, not to it.
 */
export function changesForUnit(changes: ChangeSet, unitRoot: string, unitRoots: readonly string[]): ChangeSet {
  const nested = unitRoots.filter((root) => root !== unitRoot && (unitRoot === "." || root.startsWith(`${unitRoot}/`)));
  if (nested.length === 0) return changes;
  const own = (path: string) => !nested.some((root) => path.startsWith(`${root}/`));
  return Object.freeze({
    ...changes,
    files: new Map([...changes.files].filter(([path]) => own(path))),
    deleted: Object.freeze(changes.deleted.filter(own)),
  });
}

/** What a unit shares with the units of its languages around it, to tell which changes reach it. */
export interface UnitSurroundings {
  /** Roots of the units of the unit's languages that hold it: a workspace's root, a parent build. */
  readonly above: readonly string[];
  /** Roots of every unit of the repository, whatever its language. */
  readonly units: readonly string[];
  /** The unit's languages, which name their source files and the directories a build shares. */
  readonly languages: readonly string[];
}

// A requirements or constraints file is a text file a Python build reads.
const documentation = /(?:\.(?:md|mdx|rst|adoc)|(?<!(?:^|\/)(?:requirements|constraints)[^/]*)\.txt|(?:^|\/)(?:LICENSE[^/]*|\.gitignore|\.gitattributes))$/u;

/** Source files by language: one changes the unit that holds it and the units that use it, no other. */
const sourceFiles: Readonly<Record<string, RegExp>> = {
  go: /\.go$/u,
  java: /\.(?:java|kt|groovy|scala)$/u,
  javascript: /\.[cm]?jsx?$/u,
  python: /\.py$/u,
  rust: /\.rs$/u,
  typescript: /\.[cm]?[jt]sx?$/u,
};

/**
 * Directories a build tool reads from any directory above a project, by its documented lookup:
 * Cargo's `.cargo/` configuration, Maven's `.mvn/`, Gradle's `buildSrc/`.
 */
const sharedDirectories: Readonly<Record<string, readonly string[]>> = {
  java: [".mvn", "buildSrc"],
  rust: [".cargo"],
};

/**
 * Whether the change touched a file the unit's tools inherit. No build tool lists the files it
 * shares between its modules, so the rule errs towards running a unit:
 *
 * - a file directly in a directory above the unit: a lockfile, a root manifest, shared settings;
 * - a file in a directory a build tool reads from above (`.cargo/`, `.mvn/`, `buildSrc/`);
 * - a file that is no source code and belongs to a unit of the same language that holds this one
 *   (a workspace's root), outside every other unit and every hidden directory: a version catalog,
 *   lint rules, a build's own scripts.
 *
 * Documentation does not count.
 */
export function inheritsChange(changes: ChangeSet, unitRoot: string, surroundings?: UnitSurroundings): boolean {
  if (unitRoot === ".") return false;
  const parts = unitRoot.split("/");
  const above = new Set(parts.map((_, index) => parts.slice(0, index).join("/")));
  const shared = (surroundings?.languages ?? []).flatMap((language) => sharedDirectories[language] ?? []);
  const source = (surroundings?.languages ?? []).flatMap((language) => sourceFiles[language] ?? []);
  const within = (path: string, root: string) => root === "." || path.startsWith(`${root}/`);
  const owners = (surroundings?.above ?? []).filter((root) => root !== unitRoot && within(`${unitRoot}/`, root));
  const others = (root: string) => (surroundings?.units ?? []).filter((unit) => unit !== root && within(`${unit}/`, root));
  return [...changes.files.keys(), ...changes.deleted].some((path) => {
    if (documentation.test(path)) return false;
    const slash = path.lastIndexOf("/");
    if (above.has(slash < 0 ? "" : path.slice(0, slash))) return true;
    if (shared.some((name) => [...above].some((directory) => path.startsWith(`${directory === "" ? "" : `${directory}/`}${name}/`)))) return true;
    if (source.some((pattern) => pattern.test(path))) return false;
    return owners.some((root) => within(path, root)
      && !others(root).some((unit) => within(path, unit))
      && !(root === "." ? path : path.slice(root.length + 1)).split("/").slice(0, -1).some((segment) => segment.startsWith(".")));
  });
}

export function deletedFilesInUnit(changes: ChangeSet, unitRoot: string): readonly string[] {
  const prefix = unitRoot === "." ? "" : `${unitRoot}/`;
  return changes.deleted.filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length));
}

/** The change restricted to some repository paths, such as the files an agent just edited. */
export function changesAt(changes: ChangeSet, paths: readonly string[] | undefined): ChangeSet {
  if (paths === undefined) return changes;
  const wanted = new Set(paths);
  return Object.freeze({
    ...changes,
    files: new Map([...changes.files].filter(([path]) => wanted.has(path))),
    deleted: Object.freeze(changes.deleted.filter((path) => wanted.has(path))),
  });
}

export function isLineChanged(lines: ChangedLines | undefined, line: number): boolean {
  return lines !== undefined && (lines === "all" || lines.has(line));
}

/**
 * Parses `git diff --raw --patch --unified=0 --no-renames`. Git omits patch headers for files
 * above core.bigFileThreshold, even text. Keep their raw paths for whole-file checks, replacing
 * that fallback with exact line numbers wherever a patch is available.
 */
export function parseUnifiedDiff(diff: string): {
  readonly files: ReadonlyMap<string, ChangedLines>;
  readonly deleted: readonly string[];
} {
  const files = new Map<string, Set<number> | "all">();
  const deleted = new Set<string>();
  let current: Set<number> | null = null;
  let oldPath: string | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith(":")) {
      const raw = /^:(\d+) (\d+) [0-9a-f]+ [0-9a-f]+ ([AMD])\t(.+)$/u.exec(line);
      if (!raw?.[4]) continue;
      const [, oldMode, newMode, status, name] = raw;
      const path = unquote(name);
      if (status === "D") deleted.add(path);
      // A mode-only change has no added lines. A patch below still records any content change.
      else if (status === "A" || oldMode === newMode) files.set(path, "all");
    } else if (line.startsWith("diff --git ")) {
      current = null;
      oldPath = null;
    } else if (line.startsWith("--- ")) {
      oldPath = diffPath(line.slice(4));
    } else if (line.startsWith("+++ ")) {
      const newPath = diffPath(line.slice(4));
      if (newPath === null) {
        if (oldPath !== null) deleted.add(oldPath);
        current = null;
      } else {
        const previous = files.get(newPath);
        current = previous instanceof Set ? previous : new Set<number>();
        files.set(newPath, current);
      }
    } else if (line.startsWith("@@ ") && current !== null) {
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (match === null) continue;
      const start = Number(match[1]);
      const count = match[2] === undefined ? 1 : Number(match[2]);
      for (let offset = 0; offset < count; offset += 1) current.add(start + offset);
    }
  }
  return { files, deleted: [...deleted] };
}

/**
 * Changed lines of renamed files in `git diff -M --unified=0` output, by new path: a file that was
 * only moved has none, so its old lines are not judged as new.
 */
export function parseRenamedLines(diff: string): ReadonlyMap<string, { readonly from: string; readonly lines: ReadonlySet<number> }> {
  const renamed = new Map<string, { from: string; lines: Set<number> }>();
  let current: Set<number> | null = null;
  let from: string | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      current = null;
      from = null;
    } else if (line.startsWith("rename from ")) from = unquote(line.slice("rename from ".length));
    else if (line.startsWith("rename to ") && from !== null) {
      current = new Set<number>();
      renamed.set(unquote(line.slice("rename to ".length)), { from, lines: current });
    } else if (line.startsWith("@@ ") && current !== null) {
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (match === null) continue;
      const start = Number(match[1]);
      const count = match[2] === undefined ? 1 : Number(match[2]);
      for (let offset = 0; offset < count; offset += 1) current.add(start + offset);
    }
  }
  return renamed;
}

/**
 * The text of every added line in `git diff --unified=0` output, by new-side file and line number.
 * Deleted files and binary changes contribute nothing.
 */
export function parseAddedLines(diff: string): ReadonlyMap<string, ReadonlyMap<number, string>> {
  const files = new Map<string, Map<number, string>>();
  let current: Map<number, string> | null = null;
  let next = 0;
  // Lines still owed to the current hunk: inside it, an added line such as `++ x` reads `+++ x`
  // and a removed `-- x` reads `--- x`, so only the hunk's counts tell content from a header.
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith("+")) {
        current?.set(next, line.slice(1));
        next += 1;
        newLeft -= 1;
      } else if (line.startsWith("-")) {
        oldLeft -= 1;
      } else if (line.startsWith(" ")) {
        next += 1;
        oldLeft -= 1;
        newLeft -= 1;
      }
    } else if (line.startsWith("diff --git ")) {
      current = null;
    } else if (line.startsWith("+++ ")) {
      const path = diffPath(line.slice(4));
      current = path === null ? null : files.get(path) ?? new Map<number, string>();
      if (path !== null && current !== null) files.set(path, current);
    } else if (line.startsWith("@@ ")) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      next = Number(hunk?.[2] ?? 0);
      oldLeft = hunk === null ? 0 : Number(hunk[1] ?? 1);
      newLeft = hunk === null ? 0 : Number(hunk[3] ?? 1);
    }
  }
  return files;
}

function diffPath(value: string): string | null {
  const path = value.split("\t")[0] ?? value;
  if (path === "/dev/null") return null;
  return unquote(path).replace(/^[ab]\//, "");
}

function unquote(path: string): string {
  if (!path.startsWith('"')) return path;
  try {
    return JSON.parse(path) as string;
  } catch {
    return path.slice(1, -1);
  }
}
