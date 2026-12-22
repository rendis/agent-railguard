import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  RepositoryGate,
  RepositoryGateResult,
} from "../../../domain/repository/gate.js";
import {
  compareDiagnostics,
  compareUtf8,
  relativePosixPath,
  type Diagnostic,
  type RelativePosixPath,
} from "../../../domain/shared/types.js";

const execute = promisify(execFile);
/** Keeps a command line well below the shortest limit, which is the one of Windows. */
const pathsPerCommand = 100;
const gitLockNames = Object.freeze(["HEAD.lock", "config.lock", "index.lock", "packed-refs.lock"]);

export class NodeRepositoryGate implements RepositoryGate {
  public async check(root: string): Promise<RepositoryGateResult> {
    let rootRealPath: string;
    try {
      rootRealPath = await realpath(root);
    } catch (error) {
      return blocked(resolve(root), null, null, [invalidWorktreeDiagnostic(error)]);
    }

    let inside: string;
    let bare: string;
    let topLevel: string;
    let commonValue: string;
    let gitValue: string;
    try {
      [inside, bare, topLevel, commonValue, gitValue] = await Promise.all([
        runGit(rootRealPath, ["rev-parse", "--is-inside-work-tree"]),
        runGit(rootRealPath, ["rev-parse", "--is-bare-repository"]),
        runGit(rootRealPath, ["rev-parse", "--path-format=absolute", "--show-toplevel"]),
        runGit(rootRealPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        runGit(rootRealPath, ["rev-parse", "--path-format=absolute", "--git-dir"]),
      ]);
    } catch (error) {
      return blocked(rootRealPath, null, null, [
        isNotGitRepository(error)
          ? gitUninitializedDiagnostic()
          : invalidWorktreeDiagnostic(error),
      ]);
    }

    if (inside !== "true" || bare !== "false") {
      return blocked(rootRealPath, null, null, [invalidWorktreeDiagnostic("not a non-bare worktree")]);
    }

    const [topLevelRealPath, gitCommonDirectory, gitDirectory] = await Promise.all([
      realpath(topLevel),
      realpath(commonValue),
      realpath(gitValue),
    ]);
    if (rootRealPath !== topLevelRealPath) {
      return blocked(rootRealPath, gitCommonDirectory, gitDirectory, [
        notTopLevelDiagnostic(topLevelRealPath),
      ]);
    }

    const diagnostics: Diagnostic[] = [];
    const writableLocations = [
      [rootRealPath, relativePosixPath(".", { allowRoot: true })],
      [gitCommonDirectory, relativePosixPath(".git")],
      [gitDirectory, relativePosixPath(".git")],
    ] as const;
    for (const [path, location] of writableLocations) {
      try {
        await access(path, constants.W_OK | constants.X_OK);
      } catch {
        diagnostics.push(notWritableDiagnostic(location));
      }
    }

    const lockPaths = [...new Set(
      [gitCommonDirectory, gitDirectory].flatMap((directory) =>
        gitLockNames.map((name) => resolve(directory, name)),
      ),
    )].sort(compareUtf8);
    for (const path of lockPaths) {
      if (await exists(path)) diagnostics.push(gitLockDiagnostic(basename(path)));
    }

    diagnostics.sort(compareDiagnostics);
    return Object.freeze({
      kind: diagnostics.some((diagnostic) => diagnostic.severity === "blocked")
        ? "blocked"
        : "ready",
      rootRealPath,
      gitCommonDirectory,
      gitDirectory,
      diagnostics: Object.freeze(diagnostics),
    });
  }

  public async checkPaths(root: string, paths: readonly RelativePosixPath[]): Promise<readonly Diagnostic[]> {
    if (paths.length === 0) return Object.freeze([]);
    try {
      const submodules = splitNull(await runGit(root, ["ls-files", "--stage", "-z"], false))
        .filter((record) => record.startsWith("160000 "))
        .map((record) => record.slice(record.indexOf("\t") + 1));
      // check-attr prints path, attribute and value, each ended by NUL.
      const filters: string[] = [];
      for (let start = 0; start < paths.length; start += pathsPerCommand) {
        filters.push(...splitNull(await runGit(root, ["check-attr", "-z", "filter", "--", ...paths.slice(start, start + pathsPerCommand)], false)));
      }
      const diagnostics: Diagnostic[] = [];
      for (const submodule of submodules) {
        const inside = paths.filter((path) => path === submodule || path.startsWith(`${submodule}/`));
        if (inside.length > 0) diagnostics.push(submoduleDiagnostic(submodule, inside));
      }
      const lfs = filters.flatMap((value, index) => index % 3 === 2 && value === "lfs" ? [filters[index - 2]!] : []);
      if (lfs.length > 0) diagnostics.push(lfsDiagnostic(lfs));
      return Object.freeze(diagnostics.sort(compareDiagnostics));
    } catch (error) {
      return Object.freeze([inventoryDiagnostic(error)]);
    }
  }
}

async function runGit(root: string, args: readonly string[], trim = true): Promise<string> {
  const result = await execute("git", ["-C", root, "--no-optional-locks", ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LANG: "C", LC_ALL: "C" },
  });
  return trim ? result.stdout.trim() : result.stdout;
}

function splitNull(value: string): readonly string[] {
  return Object.freeze(value.split("\0").filter((entry) => entry.length > 0));
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return false;
    throw error;
  }
}

function blocked(
  rootRealPath: string,
  gitCommonDirectory: string | null,
  gitDirectory: string | null,
  diagnostics: readonly Diagnostic[],
): RepositoryGateResult {
  return Object.freeze({
    kind: "blocked",
    rootRealPath,
    gitCommonDirectory,
    gitDirectory,
    diagnostics: Object.freeze([...diagnostics].sort(compareDiagnostics)),
  });
}

function diagnostic(input: {
  readonly code: string;
  readonly path: RelativePosixPath;
  readonly message: string;
  readonly evidence: readonly string[];
  readonly impact: string;
  readonly action: string;
}): Diagnostic {
  return Object.freeze({
    code: input.code,
    severity: "blocked",
    phase: "repository-gate",
    subjects: Object.freeze([]),
    location: Object.freeze({ path: input.path }),
    message: input.message,
    evidence: Object.freeze([...input.evidence].sort(compareUtf8)),
    impact: input.impact,
    action: input.action,
  });
}

function invalidWorktreeDiagnostic(error: unknown): Diagnostic {
  return diagnostic({
    code: "repository.gate.invalid-worktree",
    path: relativePosixPath(".git"),
    message: "A writable non-bare Git worktree is required.",
    evidence: [error instanceof Error ? error.message : String(error)],
    impact: "Railguard cannot establish a reversible project transaction.",
    action: "Run from the top-level directory of a non-bare Git worktree.",
  });
}

function gitUninitializedDiagnostic(): Diagnostic {
  return diagnostic({
    code: "repository.gate.git-uninitialized",
    path: relativePosixPath(".git"),
    message: "Git is not initialized for this project.",
    evidence: ["No Git worktree was found at the project root."],
    impact: "Railguard can browse and compose a draft, but cannot start a reversible mutation yet.",
    action: "Run `git init` in this project directory, then review the draft again.",
  });
}

function notTopLevelDiagnostic(topLevel: string): Diagnostic {
  return diagnostic({
    code: "repository.gate.not-top-level",
    path: relativePosixPath(".git"),
    message: "Railguard was not invoked from the Git worktree root.",
    evidence: [topLevel],
    impact: "Project-scoped paths would be ambiguous or incomplete.",
    action: `Run Railguard from ${topLevel}.`,
  });
}

function notWritableDiagnostic(path: RelativePosixPath): Diagnostic {
  return diagnostic({
    code: "repository.gate.not-writable",
    path,
    message: "A required transaction location is not writable.",
    evidence: [path],
    impact: "Apply and automatic rollback cannot be guaranteed.",
    action: "Grant the current user write and traversal permission, then scan again.",
  });
}

function gitLockDiagnostic(name: string): Diagnostic {
  return diagnostic({
    code: "repository.gate.git-lock-present",
    path: relativePosixPath(".git"),
    message: "Git has an active lock file.",
    evidence: [name],
    impact: "Railguard could race or interfere with another Git operation.",
    action: "Finish the active Git operation and retry; remove a stale lock only after verifying no Git process owns it.",
  });
}

function submoduleDiagnostic(submodule: string, paths: readonly string[]): Diagnostic {
  return diagnostic({
    code: "repository.gate.submodule-path",
    path: relativePosixPath(submodule),
    message: `The plan writes inside the Git submodule ${submodule}.`,
    evidence: paths,
    impact: "Those files belong to another repository, so this one could not commit them.",
    action: `Move the submodule out of ${submodule}, or choose a harness that does not use that directory.`,
  });
}

function lfsDiagnostic(paths: readonly string[]): Diagnostic {
  return diagnostic({
    code: "repository.gate.lfs-path",
    path: relativePosixPath(paths[0] ?? ".gitattributes"),
    message: "Git LFS stores files that the plan writes.",
    evidence: paths,
    impact: "The working tree may hold an LFS pointer instead of the text Railguard would edit.",
    action: "Exclude those paths from Git LFS in .gitattributes, for example with `AGENTS.md !filter !diff !merge text`.",
  });
}

function inventoryDiagnostic(error: unknown): Diagnostic {
  return diagnostic({
    code: "repository.gate.git-inventory-failed",
    path: relativePosixPath(".git"),
    message: "Git metadata could not be inspected safely.",
    evidence: [error instanceof Error ? error.message : String(error)],
    impact: "Railguard cannot prove that the repository is safe to mutate.",
    action: "Resolve the Git error and retry the repository gate.",
  });
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}

function isNotGitRepository(error: unknown): boolean {
  if (!(error instanceof Error) || !("stderr" in error)) return false;
  return /not a git repository/u.test(String(error.stderr));
}
