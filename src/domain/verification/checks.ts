export type CheckStage = "check" | "verify";

/** Lines added or modified relative to the base, or `all` for a file that is entirely new. */
export type ChangedLines = ReadonlySet<number> | "all";

/**
 * What a change touched relative to its base commit. Paths are repository-relative POSIX paths of
 * files that exist in the working tree, or in the index when `staged`; deleted paths are listed
 * separately.
 */
export interface ChangeSet {
  /** Checked-out commit, or null before the first commit. A push may have HEAD but no base. */
  readonly head?: string | null;
  /** Only committed data is sent by Git. */
  readonly push?: boolean;
  /** Base commit, or null when the repository has no commit to compare against. */
  readonly base: string | null;
  /** Human-readable origin of the base, for example `origin/main`. */
  readonly baseRef: string | null;
  readonly files: ReadonlyMap<string, ChangedLines>;
  readonly deleted: readonly string[];
  /** Exact Git moves keyed by destination. Only the size check discounts them. */
  readonly renamed?: ReadonlyMap<string, string>;
  /**
   * Only what is staged for the next commit: unstaged edits and untracked files are left out and
   * file content comes from the index.
   */
  readonly staged: boolean;
}

export interface ChangeSetReader {
  read(root: string, baseRef?: string, options?: { readonly staged?: boolean; readonly push?: boolean }): Promise<ChangeSet>;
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
  readonly nestedUnits?: readonly string[];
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
  readonly unitRoot?: string;
  readonly nestedUnits?: readonly string[];
  readonly params: CheckParams;
  readonly inputs: Readonly<Record<string, readonly string[]>>;
}

/**
 * How a check judges a whole project unit: shell run from the unit root that exits 0 when it
 * passes, 1 when it finds a problem and 4 (through `unavailable`) when it cannot run; or the
 * reason the check does not judge a whole unit.
 */
export type FullCheck =
  | { readonly kind: "script"; readonly body: string; readonly helpers?: readonly string[] }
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

/** Only diagnostic output may be shortened. */
export function processDetails(result: ProcessResult): string[] {
  const text = `${result.stdout}\n${result.stderr}`.trim();
  const all = text.length === 0 ? [] : text.split("\n");
  const tail = all.slice(-60);
  return [
    ...(result.timedOut ? ["The command timed out."] : []),
    ...(all.length > tail.length ? [`… ${all.length - tail.length} earlier line(s) omitted`] : []),
    ...tail,
  ];
}

export class TruncatedOutputError extends Error {}

/** Diagnostics can use the captured tail. A parser must see the whole stream or stop. */
export function completeStdout(result: ProcessResult, source: string): string {
  if (result.stdout === null) throw new TruncatedOutputError(`${source} was truncated.`);
  return result.stdout;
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

/** Raw records retain paths even without patches. Only identical Git moves qualify for a size discount. */
export function parseUnifiedDiff(diff: string): {
  readonly files: ReadonlyMap<string, ChangedLines>;
  readonly deleted: readonly string[];
  readonly renamed: ReadonlyMap<string, string>;
} {
  const files = new Map<string, Set<number> | "all">();
  const deleted = new Set<string>();
  const renamed = new Map<string, string>();
  const special = new Set<string>();
  const records: (string | undefined)[] = [];
  let statIndex = 0;
  let current: Set<number> | null = null;
  let oldPath: string | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith(":")) {
      const raw = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) (A|M|D|T|R100)\t([^\t]+)(?:\t([^\t]+))?$/su.exec(line);
      if (!raw?.[6]) throw new Error("Unsupported or unresolved Git change");
      const [, , after, oldId, newId, status, name, target] = raw;
      const path = unquote(name);
      records.push(status === "M" ? path : undefined);
      if (status === "D" || status === "R100" || status === "T") deleted.add(path);
      if (status === "D") continue;
      const destination = target ? unquote(target) : path;
      if (status === "R100" && target && oldId === newId) renamed.set(destination, path);
      if (!after?.startsWith("100")) special.add(destination);
      files.set(destination, special.has(destination) ? new Set() : "all");
    } else if (/^(?:\d+|-)\t(?:\d+|-)\t/u.test(line)) {
      // Git emits --numstat in raw order, displaying renames as ambiguous "old => new" strings.
      // Match only modifications so a rename cannot erase the line count of another path.
      const path = records[statIndex++];
      if (path && line.startsWith("0\t0\t") && unquote(line.slice(4)) === path) files.set(path, new Set());
    } else if (line.startsWith("diff --git ")) {
      current = null;
      oldPath = null;
    } else if (line.startsWith("--- ")) {
      oldPath = diffPath(line.slice(4));
    } else if (line.startsWith("+++ ")) {
      const path = diffPath(line.slice(4));
      current = null;
      if (path === null) {
        if (oldPath !== null && !files.has(oldPath)) deleted.add(oldPath);
      } else if (!special.has(path)) {
        current = new Set<number>();
        files.set(path, current);
      }
    } else if (line.startsWith("@@ ") && current !== null) {
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (match === null) throw new Error("Malformed Git hunk");
      const start = Number(match[1]);
      const count = Number(match[2] ?? 1);
      for (let offset = 0; offset < count; offset += 1) current.add(start + offset);
    }
  }
  return { files, deleted: [...deleted], renamed };
}

/**
 * Added text by result file and line. In a combined merge diff, Git writes one
 * prefix per parent. Only lines added against every parent belong to the merge.
 */
export function parseAddedLines(diff: string): ReadonlyMap<string, ReadonlyMap<number, string>> {
  const files = new Map<string, Map<number, string>>();
  let current: Map<number, string> | null = null;
  let next = 0;
  let additions = "";
  for (const line of diff.split("\n")) {
    // Git can underflow the result length on a deletion-only combined hunk.
    // File and hunk headers are unambiguous even when added text begins with "+++".
    if (line.startsWith("diff --")) {
      current = null;
      additions = "";
    } else if (!additions && line.startsWith("+++ ")) {
      const path = diffPath(line.slice(4));
      current = path === null ? null : files.get(path) ?? new Map<number, string>();
      if (path !== null && current !== null) files.set(path, current);
    } else if (line.startsWith("@@")) {
      const hunk = /^(@{2,}) (?:-\d+(?:,\d+)? )+\+(\d+)(?:,\d+)? \1/u.exec(line);
      if (!hunk?.[1]) throw new Error("Malformed Git hunk");
      additions = "+".repeat(hunk[1].length - 1);
      next = Number(hunk[2]);
    } else if (additions && line && !line.startsWith("\\")) {
      const prefix = line.slice(0, additions.length);
      if (prefix.includes("-")) continue;
      if (!current || prefix.length !== additions.length || /[^ +]/u.test(prefix)) throw new Error("Malformed Git patch");
      if (prefix === additions) current.set(next, line.slice(prefix.length));
      next += 1;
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
  // Git quotes bytes outside printable ASCII in octal, plus C escapes absent from JSON.
  const quoted = path.replace(/\\\\|\\a|\\v|(?:\\[0-7]{3})+/gu, (text) => {
    if (text === "\\\\") return text;
    if (text === "\\a") return "\\u0007";
    if (text === "\\v") return "\\u000b";
    const bytes = text.slice(1).split("\\").map((octal) => Number.parseInt(octal, 8));
    const value = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(bytes));
    return JSON.stringify(value).slice(1, -1);
  });
  return JSON.parse(quoted) as string;
}
