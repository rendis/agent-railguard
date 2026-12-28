import { readdir, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { completeStdout, type ProcessRunner } from "../../../domain/verification/checks.js";
import { compareUtf8 } from "../../../shared/compare-utf8.js";

const simultaneousReads = 32;

export interface FoundRepositories {
  /** Root of the worktree that holds the folder, or null outside Git. */
  readonly worktree: string | null;
  /** Relative paths, with `/` separators. */
  readonly paths: readonly string[];
  readonly ignored: ReadonlySet<string>;
  /** Folders without permission to look into. What is below them is not known. */
  readonly unreadable: readonly string[];
}

/**
 * The repositories checked out below a folder at any depth, also inside another one, without submodules,
 * the folder's own other worktrees and what is installed in `node_modules`.
 */
export async function findRepositoriesBelow(process: ProcessRunner, folder: string): Promise<FoundRepositories> {
  const root = await realpath(folder);
  const git = async (cwd: string, ...args: string[]) => {
    const result = await process.run("git", args, { cwd, timeoutMs: 60_000 });
    return result.exitCode === 0 ? completeStdout(result, "Git output").replace(/\r?\n$/u, "") : null;
  };
  const commonDirectory = (cwd: string) => git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const worktree = await git(root, "rev-parse", "--show-toplevel");
  const own = worktree === null ? null : await commonDirectory(root);
  const isCheckout = async (directory: string): Promise<boolean> => {
    // A bare repository or a broken link is not a checkout, but checkouts can be below it.
    const [top, common, container] = await Promise.all([
      git(directory, "rev-parse", "--show-toplevel"), commonDirectory(directory),
      git(directory, "rev-parse", "--show-superproject-working-tree"),
    ]);
    return top !== null && common !== null && common !== own && container === "" && await realpath(top) === directory;
  };
  const paths: string[] = [];
  const unreadable: string[] = [];
  const named = (directory: string) => relative(root, directory).split(sep).join("/");
  const pending = [root];
  while (pending.length > 0) {
    await Promise.all(pending.splice(-simultaneousReads).map(async (directory) => {
      const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "EACCES" || error.code === "EPERM") unreadable.push(named(directory));
        else if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
        return [];
      });
      if (directory !== root && entries.some(({ name }) => name === ".git") && await isCheckout(directory)) {
        paths.push(named(directory));
      }
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name !== ".git" && entry.name !== "node_modules") pending.push(join(directory, entry.name));
      }
    }));
  }
  paths.sort(compareUtf8);
  // Git answers for its own worktree only: what is inside another checkout is ignored with it.
  const holders = paths.filter((path) => !paths.some((other) => path.startsWith(`${other}/`)));
  const ignored = worktree === null || holders.length === 0 ? null
    : await git(root, "-c", "core.quotePath=false", "check-ignore", "--", ...holders);
  const ignoredHolders = ignored?.split("\n") ?? [];
  return { worktree, paths, unreadable: unreadable.sort(compareUtf8), ignored: new Set(paths.filter((path) => ignoredHolders.some((holder) => path === holder || path.startsWith(`${holder}/`)))) };
}
