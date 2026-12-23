import { readdir, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { completeStdout, type ProcessRunner } from "../../../domain/verification/checks.js";
import { compareUtf8 } from "../../../shared/compare-utf8.js";

const maximumDepth = 4;

export interface FoundRepositories {
  /** Root of the worktree that holds the folder, or null outside Git. */
  readonly worktree: string | null;
  /** Relative paths, with `/` separators. */
  readonly paths: readonly string[];
  readonly ignored: ReadonlySet<string>;
}

/** The repositories checked out below a folder, without its submodules and its own other worktrees. */
export async function findRepositoriesBelow(process: ProcessRunner, folder: string): Promise<FoundRepositories> {
  const root = await realpath(folder);
  const git = async (cwd: string, ...args: string[]) => {
    const result = await process.run("git", args, { cwd, timeoutMs: 60_000 });
    return result.exitCode === 0 ? completeStdout(result, "Git output").trimEnd() : null;
  };
  const commonDirectory = (cwd: string) => git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const worktree = await git(root, "rev-parse", "--show-toplevel");
  const own = worktree === null ? null : await commonDirectory(root);
  const paths: string[] = [];
  const visit = async (directory: string, depth: number): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    if (depth > 0 && entries.some((entry) => entry.name === ".git")) {
      // A bare repository or a broken link is not a checkout, but checkouts can be below it.
      const [top, common] = await Promise.all([git(directory, "rev-parse", "--show-toplevel"), commonDirectory(directory)]);
      if (top !== null && common !== null && await realpath(top) === directory) {
        if (own === null || (common !== own && !common.startsWith(`${own}/`))) {
          paths.push(relative(root, directory).split(sep).join("/"));
        }
        return;
      }
    }
    if (depth === maximumDepth) return;
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== ".git" && entry.name !== "node_modules") {
        await visit(join(directory, entry.name), depth + 1);
      }
    }
  };
  await visit(root, 0);
  paths.sort(compareUtf8);
  const ignored = worktree === null || paths.length === 0 ? null
    : await git(root, "-c", "core.quotePath=false", "check-ignore", "--", ...paths);
  return { worktree, paths, ignored: new Set(ignored?.split("\n") ?? []) };
}
