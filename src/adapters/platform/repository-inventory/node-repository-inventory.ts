import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, opendir, readlink, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type {
  RepositoryDirectoryEntry,
  RepositoryEntry,
  RepositoryFileEntry,
  RepositoryInventory,
  RepositorySnapshot,
  RepositorySymlinkEntry,
  SnapshotRead,
} from "../../../domain/repository/model.js";
import {
  ReadonlyBytes,
  compareUtf8,
  relativePosixPath,
  sha256,
  type RelativePosixPath,
} from "../../../domain/shared/types.js";
import { posixFileModes } from "../file-mode/file-mode.js";

export interface RepositoryInventoryOptions {
  readonly maxEntries?: number;
  readonly maxDepth?: number;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  readonly excludedDirectories?: readonly string[];
  /** Loads what Git ignores under a root; the default asks Git. */
  readonly loadIgnoreIndex?: (root: string) => Promise<GitIgnoreIndex>;
}

const defaultExcludedDirectories = Object.freeze([
  ".git",
  ".next",
  ".pnpm-store",
  "__pycache__",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "target",
  "vendor",
]);

/**
 * The configuration Railguard reads and writes: its own directory, each harness adapter's
 * project surfaces and Claude Code's local settings. These stay inventoried even when Git ignores them, a directory with all it
 * holds; the rest of an ignored directory (captures, transcripts, caches) is not.
 */
export const inventoriedConfigurationPaths = Object.freeze([
  ".agents/skills",
  ".claude/agents",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".claude/skills",
  ".codex/agents",
  ".codex/config.toml",
  ".codex/hooks.json",
  ".cursor/agents",
  ".cursor/hooks.json",
  ".cursor/mcp.json",
  ".github/agents",
  ".opencode/agents",
  ".railguard",
  ".vscode/mcp.json",
]);

/** Whether a path inside an ignored directory is configuration, or leads to some. */
function keptWhenIgnored(path: string): boolean {
  return inventoriedConfigurationPaths.some((kept) =>
    path === kept || path.startsWith(`${kept}/`) || kept.startsWith(`${path}/`));
}

const execute = promisify(execFile);

interface InventoryBudget {
  entries: number;
  bytes: number;
}

class CapturedRepositorySnapshot implements RepositorySnapshot {
  readonly #files: ReadonlyMap<RelativePosixPath, { readonly bytes: ReadonlyBytes; readonly mode: number }>;

  public constructor(
    public readonly logicalRoot: string,
    public readonly realRoot: string,
    public readonly fingerprint: ReturnType<typeof sha256>,
    public readonly entries: readonly RepositoryEntry[],
    files: ReadonlyMap<RelativePosixPath, { readonly bytes: ReadonlyBytes; readonly mode: number }>,
    public readonly posixModes: boolean = posixFileModes,
  ) {
    this.#files = files;
  }

  public async read(path: RelativePosixPath, maxBytes: number): Promise<SnapshotRead> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      throw new TypeError("Read limit must be a non-negative safe integer");
    }
    const file = this.#files.get(path);
    if (file === undefined) {
      throw new Error(`Snapshot path is not a regular file: ${path}`);
    }
    if (file.bytes.byteLength > maxBytes) {
      throw new Error(`Snapshot path exceeds read limit: ${path}`);
    }
    return Object.freeze({
      path,
      mode: file.mode,
      digest: file.bytes.digest(),
      bytes: new ReadonlyBytes(file.bytes.copy()),
    });
  }
}

export class NodeRepositoryInventory implements RepositoryInventory {
  readonly #maxEntries: number;
  readonly #maxDepth: number;
  readonly #maxFileBytes: number;
  readonly #maxTotalBytes: number;
  readonly #excludedDirectories: ReadonlySet<string>;
  readonly #loadIgnoreIndex: (root: string) => Promise<GitIgnoreIndex>;

  public constructor(options: RepositoryInventoryOptions = {}) {
    this.#maxEntries = options.maxEntries ?? 50_000;
    this.#maxDepth = options.maxDepth ?? 64;
    this.#maxFileBytes = options.maxFileBytes ?? 32 * 1024 * 1024;
    this.#maxTotalBytes = options.maxTotalBytes ?? 512 * 1024 * 1024;
    this.#excludedDirectories = new Set(
      options.excludedDirectories ?? defaultExcludedDirectories,
    );
    this.#loadIgnoreIndex = options.loadIgnoreIndex ?? loadGitIgnoreIndex;

    for (const [name, value] of [
      ["maxEntries", this.#maxEntries],
      ["maxDepth", this.#maxDepth],
      ["maxFileBytes", this.#maxFileBytes],
      ["maxTotalBytes", this.#maxTotalBytes],
    ] as const) {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new TypeError(`${name} must be a positive safe integer`);
      }
    }
  }

  public async snapshot(root: string): Promise<RepositorySnapshot> {
    const logicalRoot = resolve(root);
    const rootStat = await stat(logicalRoot);
    if (!rootStat.isDirectory()) {
      throw new Error(`Repository root is not a directory: ${logicalRoot}`);
    }
    const rootRealPath = await realpath(logicalRoot);
    const entries: RepositoryEntry[] = [];
    const files = new Map<RelativePosixPath, { readonly bytes: ReadonlyBytes; readonly mode: number }>();
    const budget: InventoryBudget = { entries: 0, bytes: 0 };
    const ignoreIndex = await this.#loadIgnoreIndex(logicalRoot);

    await this.#walk({
      absoluteDirectory: logicalRoot,
      relativeDirectory: "",
      depth: 0,
      rootRealPath,
      ignoreIndex,
      entries,
      files,
      budget,
    });

    entries.sort((left, right) => compareUtf8(left.path, right.path));
    const records = entries.map((entry) => {
      if (entry.kind === "file") {
        return `F\0${entry.path}\0${entry.mode.toString(8)}\0${entry.size}\0${entry.digest}\n`;
      }
      if (entry.kind === "directory") {
        return `D\0${entry.path}\0${entry.mode.toString(8)}\n`;
      }
      return `L\0${entry.path}\0${entry.target}\0${entry.escapesRoot ? "escape" : "contained"}\n`;
    });

    return new CapturedRepositorySnapshot(
      logicalRoot,
      rootRealPath,
      sha256(records.join("")),
      Object.freeze(entries.map((entry) => Object.freeze(entry))),
      files,
    );
  }

  async #walk(input: {
    readonly absoluteDirectory: string;
    readonly relativeDirectory: string;
    readonly depth: number;
    readonly rootRealPath: string;
    readonly ignoreIndex: GitIgnoreIndex;
    /** Whether this directory is, or lies inside, one Git ignores. */
    readonly ignored?: boolean;
    readonly entries: RepositoryEntry[];
    readonly files: Map<RelativePosixPath, { readonly bytes: ReadonlyBytes; readonly mode: number }>;
    readonly budget: InventoryBudget;
  }): Promise<void> {
    if (input.depth > this.#maxDepth) {
      throw new Error(`Repository inventory exceeded depth limit ${this.#maxDepth}`);
    }

    const directory = await opendir(input.absoluteDirectory);
    const directoryEntries = [];
    for await (const entry of directory) {
      directoryEntries.push(entry);
    }
    directoryEntries.sort((left, right) => compareUtf8(left.name, right.name));
    const childPath = (name: string): string =>
      input.relativeDirectory.length === 0 ? name : `${input.relativeDirectory}/${name}`;
    const ignoredChildren =
      input.ignored === true
        ? new Set<string>()
        : await input.ignoreIndex.ignoredDirectories(
            directoryEntries
              .filter((entry) => entry.isDirectory() && entry.name !== ".git" && !this.#excludedDirectories.has(entry.name))
              .map((entry) => childPath(entry.name)),
          );

    for (const directoryEntry of directoryEntries) {
      const relativeValue = childPath(directoryEntry.name);
      const ignored = input.ignored === true || ignoredChildren.has(relativeValue);
      if (
        directoryEntry.name === ".git" ||
        (directoryEntry.isDirectory() && this.#excludedDirectories.has(directoryEntry.name)) ||
        (ignored && !keptWhenIgnored(relativeValue))
      ) {
        continue;
      }
      input.budget.entries += 1;
      if (input.budget.entries > this.#maxEntries) {
        throw new Error(`Repository inventory exceeded entry limit ${this.#maxEntries}`);
      }

      const path = relativePosixPath(relativeValue);
      const absolutePath = resolve(input.absoluteDirectory, directoryEntry.name);
      const pathStat = await lstat(absolutePath);

      if (pathStat.isSymbolicLink()) {
        const target = await readlink(absolutePath);
        let resolvedPath: string | null = null;
        try {
          resolvedPath = await realpath(absolutePath);
        } catch {
          resolvedPath = null;
        }
        const entry: RepositorySymlinkEntry = Object.freeze({
          kind: "symlink",
          path,
          target,
          resolvedPath,
          escapesRoot:
            resolvedPath === null ? false : !isInsideRoot(input.rootRealPath, resolvedPath),
        });
        input.entries.push(entry);
        continue;
      }

      if (pathStat.isDirectory()) {
        // Another repository (a linked worktree, a submodule, a nested clone) is not this one's.
        if (await isNestedRepository(absolutePath)) continue;
        const resolvedDirectory = await realpath(absolutePath);
        if (!isInsideRoot(input.rootRealPath, resolvedDirectory)) {
          throw new Error(`Repository directory escapes root: ${path}`);
        }
        const entry: RepositoryDirectoryEntry = Object.freeze({
          kind: "directory",
          path,
          mode: pathStat.mode & 0o777,
        });
        input.entries.push(entry);
        await this.#walk({
          ...input,
          absoluteDirectory: absolutePath,
          relativeDirectory: relativeValue,
          depth: input.depth + 1,
          ignored,
        });
        continue;
      }

      if (!pathStat.isFile()) {
        throw new Error(`Repository contains unsupported entry type: ${path}`);
      }
      if (pathStat.size > this.#maxFileBytes) {
        throw new Error(`Repository file exceeds file byte limit: ${path}`);
      }
      input.budget.bytes += pathStat.size;
      if (input.budget.bytes > this.#maxTotalBytes) {
        throw new Error(`Repository inventory exceeded total byte limit ${this.#maxTotalBytes}`);
      }

      const noFollow = "O_NOFOLLOW" in constants ? constants.O_NOFOLLOW : 0;
      const handle = await open(absolutePath, constants.O_RDONLY | noFollow);
      let bytes: Uint8Array;
      let fileMode: number;
      try {
        const openedStat = await handle.stat();
        if (!openedStat.isFile() || openedStat.size !== pathStat.size) {
          throw new Error(`Repository file changed during inventory: ${path}`);
        }
        bytes = await handle.readFile();
        fileMode = openedStat.mode & 0o777;
      } finally {
        await handle.close();
      }
      const resolvedFile = await realpath(absolutePath);
      if (!isInsideRoot(input.rootRealPath, resolvedFile)) {
        throw new Error(`Repository file escapes root: ${path}`);
      }
      const readonlyBytes = new ReadonlyBytes(bytes);
      const entry: RepositoryFileEntry = Object.freeze({
        kind: "file",
        path,
        mode: fileMode,
        size: readonlyBytes.byteLength,
        digest: readonlyBytes.digest(),
      });
      input.entries.push(entry);
      input.files.set(path, { bytes: readonlyBytes, mode: fileMode });
    }
  }
}

/** What Git ignores under a repository root, answered per directory listing. */
export interface GitIgnoreIndex {
  /** The subset of `paths` (root-relative directories) that Git ignores. */
  ignoredDirectories(paths: readonly string[]): Promise<ReadonlySet<string>>;
}

/**
 * Directories Git ignores: output, caches and local captures, hidden or not, are not project
 * inputs. Only `inventoriedConfigurationPaths` inside them is walked; nested repositories are
 * skipped separately. Two listings taken before the walk answer most directories; a directory
 * in neither (created since, for example by a build running beside the walk) is asked of
 * `git check-ignore`, once per listing that holds such directories. Outside a Git work tree
 * nothing is ignored.
 */
export async function loadGitIgnoreIndex(root: string): Promise<GitIgnoreIndex> {
  let ignored: Set<string>;
  const known = new Set<string>();
  try {
    const ignoredListing = await gitLines(root, [
      "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z",
    ]);
    ignored = new Set(ignoredListing.filter((path) => path.endsWith("/")).map((path) => path.slice(0, -1)));
    for (const path of await gitLines(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"])) {
      for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
        known.add(path.slice(0, slash));
      }
    }
  } catch {
    return Object.freeze({ ignoredDirectories: async () => new Set<string>() });
  }
  return Object.freeze({
    async ignoredDirectories(paths: readonly string[]): Promise<ReadonlySet<string>> {
      const result = new Set(paths.filter((path) => ignored.has(path)));
      const unseen = paths.filter((path) => !ignored.has(path) && !known.has(path));
      if (unseen.length > 0) {
        for (const path of await checkIgnore(root, unseen)) result.add(path);
      }
      return result;
    },
  });
}

async function gitLines(root: string, args: readonly string[]): Promise<string[]> {
  const { stdout } = await execute("git", ["-C", root, ...args], { maxBuffer: 64 * 1024 * 1024 });
  return stdout.split("\0").filter((path) => path.length > 0);
}

/** The paths Git ignores, by `git check-ignore`; it exits 1 when none is. */
async function checkIgnore(root: string, paths: readonly string[]): Promise<string[]> {
  return await new Promise((resolvePaths, reject) => {
    const child = execFile(
      "git",
      ["-C", root, "check-ignore", "--stdin", "-z"],
      { maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => {
        if (error !== null && error.code !== 1) {
          reject(new Error(`git check-ignore failed: ${error.message}`));
          return;
        }
        resolvePaths(stdout.split("\0").filter((path) => path.length > 0));
      },
    );
    child.stdin?.end(paths.map((path) => `${path}\0`).join(""));
  });
}

/** A directory with its own `.git` (a file for a linked worktree or submodule, a directory for a clone). */
async function isNestedRepository(directory: string): Promise<boolean> {
  try {
    await lstat(resolve(directory, ".git"));
    return true;
  } catch {
    return false;
  }
}

function isInsideRoot(root: string, candidate: string): boolean {
  const difference = relative(root, candidate);
  return (
    difference === "" ||
    (!difference.startsWith(`..${sep}`) && difference !== ".." && !isAbsolute(difference))
  );
}
