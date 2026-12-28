import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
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
  StackSnapshot,
} from "../../../domain/repository/model.js";
import {
  ReadonlyBytes,
  compareUtf8,
  relativePosixPath,
  sha256,
  type RelativePosixPath,
  type Sha256Digest,
} from "../../../domain/shared/types.js";
import { posixFileModes } from "../file-mode/file-mode.js";
import { stagedEntries } from "../git/staged-entries.js";

export interface RepositoryInventoryOptions {
  readonly maxEntries?: number;
  readonly maxDepth?: number;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  /** Loads what Git ignores under a root; the default asks Git. */
  readonly loadIgnoreIndex?: (root: string) => Promise<GitIgnoreIndex>;
}

/** Third-party code: Go and npm themselves leave these out of the project's own, also when Git has them. */
const dependencyDirectories: ReadonlySet<string> = new Set([".pnpm-store", "node_modules", "vendor"]);

/** Usual names of output. They decide only while Git has nothing inside: what it has is the project's. */
const outputDirectories: ReadonlySet<string> = new Set([".next", "__pycache__", "build", "coverage", "dist", "target"]);

/** Keep managed roots visible even when Git ignores the surrounding directory. */
export const inventoriedConfigurationPaths = Object.freeze([
  ".agents/skills",
  ".claude/skills",
  ".railguard",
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
  cached: number;
}

// Bound the cache while keeping every byte in the fingerprint.
const cacheFileBytes = 4 * 1024 * 1024;
const cacheTotalBytes = 64 * 1024 * 1024;

interface CapturedFile {
  readonly entry: RepositoryFileEntry;
  readonly bytes: ReadonlyBytes | undefined;
}

async function captureFile(
  root: string,
  path: RelativePosixPath,
  size: number,
  retain: boolean,
): Promise<CapturedFile> {
  const absolutePath = resolve(root, path);
  const noFollow = "O_NOFOLLOW" in constants ? constants.O_NOFOLLOW : 0;
  const handle = await open(absolutePath, constants.O_RDONLY | noFollow);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size !== size) {
      throw new Error(`Repository file changed during inventory: ${path}`);
    }
    if (!isInsideRoot(root, await realpath(absolutePath))) {
      throw new Error(`Repository file escapes root: ${path}`);
    }
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(retain ? size : Math.min(size, 256 * 1024));
    let offset = 0;
    while (offset < size) {
      const start = retain ? offset : 0;
      const length = Math.min(size - offset, buffer.length - start);
      const { bytesRead } = await handle.read(buffer, start, length, offset);
      if (bytesRead === 0) throw new Error(`Repository file changed during inventory: ${path}`);
      hash.update(buffer.subarray(start, start + bytesRead));
      offset += bytesRead;
    }
    const end = await handle.stat();
    if (end.size !== size || end.mtimeMs !== opened.mtimeMs || end.mode !== opened.mode) {
      throw new Error(`Repository file changed during inventory: ${path}`);
    }
    const entry: RepositoryFileEntry = Object.freeze({
      kind: "file",
      path,
      mode: opened.mode & 0o777,
      size,
      digest: `sha256:${hash.digest("hex")}` as Sha256Digest,
    });
    return { entry, bytes: retain ? new ReadonlyBytes(buffer) : undefined };
  } finally {
    await handle.close();
  }
}

class CapturedRepositorySnapshot implements RepositorySnapshot {
  readonly #files: ReadonlyMap<RelativePosixPath, CapturedFile>;

  public constructor(
    public readonly logicalRoot: string,
    public readonly realRoot: string,
    public readonly fingerprint: ReturnType<typeof sha256>,
    public readonly entries: readonly RepositoryEntry[],
    files: ReadonlyMap<RelativePosixPath, CapturedFile>,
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
    const { mode, digest, size } = file.entry;
    if (size > maxBytes) {
      throw new Error(`Snapshot path exceeds read limit: ${path}`);
    }
    // Deferred reads may return only the bytes and mode captured by this snapshot.
    const source = file.bytes === undefined ? await captureFile(this.realRoot, path, size, true) : file;
    if (source.bytes === undefined || source.entry.digest !== digest || source.entry.mode !== mode) {
      throw new Error(`Repository file changed since inventory: ${path}`);
    }
    return Object.freeze({ path, mode, digest, bytes: source.bytes });
  }
}

export class NodeRepositoryInventory implements RepositoryInventory {
  readonly #maxEntries: number;
  readonly #maxDepth: number;
  readonly #maxFileBytes: number;
  readonly #maxTotalBytes: number;
  readonly #loadIgnoreIndex: (root: string) => Promise<GitIgnoreIndex>;

  public constructor(options: RepositoryInventoryOptions = {}) {
    this.#maxEntries = options.maxEntries ?? Number.MAX_SAFE_INTEGER;
    this.#maxDepth = options.maxDepth ?? 64;
    this.#maxFileBytes = options.maxFileBytes ?? Number.MAX_SAFE_INTEGER;
    this.#maxTotalBytes = options.maxTotalBytes ?? Number.MAX_SAFE_INTEGER;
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

  public async stackSnapshot(root: string, staged: boolean): Promise<StackSnapshot> {
    const realRoot = await realpath(root);
    const entries: Pick<RepositoryFileEntry, "kind" | "path">[] = [];
    if (staged) {
      // Read the index by object id. A partially staged manifest must not change the set of units.
      const blobs = new Map<string, string>();
      for (const entry of await stagedEntries(realRoot, 64 * 1024 * 1024)) {
        if (!entry.mode.startsWith("100")) continue;
        const path = relativePosixPath(entry.path);
        const directories = path.split("/").slice(0, -1);
        if (directories.some(dir => dependencyDirectories.has(dir))) continue;
        if (entries.length >= this.#maxEntries || directories.length > this.#maxDepth) {
          throw new Error("Git index exceeds repository inventory limits");
        }
        blobs.set(path, entry.oid);
        entries.push({ kind: "file", path });
      }
      return {
        realRoot, entries,
        async read(path, maxBytes) {
          const oid = blobs.get(path);
          if (!oid) throw new Error("Missing Git index entry: " + path);
          const { stdout } = await execute("git", ["-C", realRoot, "cat-file", "blob", oid], {
            maxBuffer: maxBytes, encoding: "buffer",
          });
          return { bytes: new ReadonlyBytes(stdout) };
        },
      };
    }
    await this.#inventory(realRoot, entries);
    return {
      realRoot, entries,
      async read(path, maxBytes) {
        const file = await lstat(resolve(realRoot, path));
        if (!file.isFile() || file.size > maxBytes) throw new Error("Cannot read manifest: " + path);
        const captured = await captureFile(realRoot, path, file.size, true);
        return { bytes: captured.bytes! };
      },
    };
  }

  async #inventory(root: string, stackEntries?: Pick<RepositoryFileEntry, "kind" | "path">[]) {
    const logicalRoot = resolve(root);
    const rootStat = await stat(logicalRoot);
    if (!rootStat.isDirectory()) {
      throw new Error(`Repository root is not a directory: ${logicalRoot}`);
    }
    const rootRealPath = await realpath(logicalRoot);
    const entries: RepositoryEntry[] = [];
    const files = new Map<RelativePosixPath, CapturedFile>();
    const budget: InventoryBudget = { entries: 0, bytes: 0, cached: 0 };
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
      stackEntries,
    });
    return { logicalRoot, rootRealPath, entries, files };
  }

  public async snapshot(root: string): Promise<RepositorySnapshot> {
    const { logicalRoot, rootRealPath, entries, files } = await this.#inventory(root);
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
    readonly files: Map<RelativePosixPath, CapturedFile>;
    readonly budget: InventoryBudget;
    readonly stackEntries: Pick<RepositoryFileEntry, "kind" | "path">[] | undefined;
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
              .filter((entry) => entry.isDirectory() && entry.name !== ".git" && !dependencyDirectories.has(entry.name))
              .map((entry) => childPath(entry.name)),
          );

    for (const directoryEntry of directoryEntries) {
      const relativeValue = childPath(directoryEntry.name);
      const ignored = input.ignored === true || ignoredChildren.has(relativeValue);
      if (
        directoryEntry.name === ".git" ||
        (directoryEntry.isDirectory() && (dependencyDirectories.has(directoryEntry.name) ||
          (outputDirectories.has(directoryEntry.name) && !input.ignoreIndex.isVersioned(relativeValue)))) ||
        (ignored && !keptWhenIgnored(relativeValue))
      ) {
        continue;
      }
      input.budget.entries += 1;
      if (input.budget.entries > this.#maxEntries) {
        throw new Error(`Repository inventory exceeded entry limit ${this.#maxEntries}`);
      }

      const path = relativePosixPath(relativeValue);
      if (input.stackEntries && !directoryEntry.isDirectory()) {
        if (directoryEntry.isFile()) input.stackEntries.push({ kind: "file", path });
        continue;
      }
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

      // Git cannot track a socket, a pipe or a device, so a running service's are not content.
      if (!pathStat.isFile()) continue;
      if (pathStat.size > this.#maxFileBytes) {
        throw new Error(`Repository file exceeds file byte limit: ${path}`);
      }
      input.budget.bytes += pathStat.size;
      if (input.budget.bytes > this.#maxTotalBytes) {
        throw new Error(`Repository inventory exceeded total byte limit ${this.#maxTotalBytes}`);
      }

      const retain = pathStat.size <= Math.min(cacheFileBytes, cacheTotalBytes - input.budget.cached);
      const file = await captureFile(input.rootRealPath, path, pathStat.size, retain);
      input.budget.cached += file.bytes?.byteLength ?? 0;
      input.entries.push(file.entry);
      input.files.set(path, file);
    }
  }
}

/** What Git ignores under a repository root, answered per directory listing. */
export interface GitIgnoreIndex {
  /** The subset of `paths` (root-relative directories) that Git ignores. */
  ignoredDirectories(paths: readonly string[]): Promise<ReadonlySet<string>>;
  /** Whether Git has a file inside this root-relative directory. */
  isVersioned(path: string): boolean;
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
  const versioned = new Set<string>();
  try {
    const ignoredListing = await gitLines(root, [
      "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z",
    ]);
    ignored = new Set(ignoredListing.filter((path) => path.endsWith("/")).map((path) => path.slice(0, -1)));
    for (const [option, directories] of [["--cached", versioned], ["--others", known]] as const) {
      for (const path of await gitLines(root, ["ls-files", option, "--exclude-standard", "-z"])) {
        for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
          directories.add(path.slice(0, slash));
        }
      }
    }
  } catch {
    return Object.freeze({ ignoredDirectories: async () => new Set<string>(), isVersioned: () => false });
  }
  return Object.freeze({
    async ignoredDirectories(paths: readonly string[]): Promise<ReadonlySet<string>> {
      const result = new Set(paths.filter((path) => ignored.has(path)));
      const unseen = paths.filter((path) => !ignored.has(path) && !known.has(path) && !versioned.has(path));
      if (unseen.length > 0) {
        for (const path of await checkIgnore(root, unseen)) result.add(path);
      }
      return result;
    },
    isVersioned: (path: string) => versioned.has(path),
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
