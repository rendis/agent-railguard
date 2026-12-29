import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdtemp, readFile, readlink, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  completeStdout,
  parseUnifiedDiff,
  type ChangedLines,
  type ChangeSet,
  type ChangeSetReader,
  type ProcessRunner,
} from "../../../domain/verification/checks.js";
import { textLineCount } from "../../../domain/verification/change-guard.js";
import { withoutGitRepository } from "../process/node-process-runner.js";
import { stagedDiff, stagedEntries } from "./staged-entries.js";

const execute = promisify(execFile);
const defaultBranchCandidates = ["origin/main", "origin/master", "main", "master"];

/**
 * Computes what the working tree changed relative to a base commit. Without an explicit base it
 * uses the merge-base with the remote default branch (or a local main/master), so a branch is
 * judged by everything it adds. A repository with commits but no resolvable default branch, such
 * as a shallow CI checkout, is rejected instead of being compared with itself. With `staged` it reads
 * the index instead, so a commit is judged by exactly what it will hold. A push is the
 * destination's previous commit to HEAD, independent of the local branch name.
 */
export class NodeChangeSetReader implements ChangeSetReader {
  public constructor(private readonly process: ProcessRunner) {}

  public async read(root: string, baseRef?: string, options: Parameters<ChangeSetReader["read"]>[2] = {}): Promise<ChangeSet> {
    const staged = options.staged === true;
    const push = options.push === true;
    const head = await this.#commit(root, "HEAD");
    if (push && (head === null || !baseRef || staged)) {
      throw new Error("A push requires HEAD and a destination base. Run railguard sync --yes to regenerate the hook.");
    }
    if (head === null) {
      if (baseRef !== undefined && !(staged && baseRef === "HEAD")) throw new Error(`Cannot resolve base ${baseRef} without HEAD`);
      // An unreadable HEAD must not silently turn a repository into an initial commit.
      const branch = await this.#git(root, ["symbolic-ref", "--quiet", "HEAD"]);
      if (!branch || (await this.process.run("git", ["show-ref", "--verify", "--quiet", branch.trim()], {
        cwd: root, timeoutMs: 60_000,
      })).exitCode !== 1) throw new Error("Cannot read the HEAD commit");
    }
    // An empty destination receives all history. Other pushes compare with the actual
    // destination tip. A pre-commit check explicitly requests HEAD as its base.
    const initial = push && head !== null && baseRef === "0".repeat(head.length);
    const base = head === null || initial ? null
      : baseRef === "HEAD" ? { commit: head, label: "HEAD" }
      : await this.#base(root, baseRef, push);
    const files = new Map<string, ChangedLines>();
    const deleted = new Set<string>();
    let unpatched: ReadonlySet<string> | undefined;
    let renamed: ReadonlyMap<string, string> | undefined;
    if (base !== null) {
      const diff = await diffHeaders(root, [
        ...diffArgs(staged), "-M100%", "--raw", "--numstat", base.commit, ...(push && head ? [head] : []), "--",
      ]);
      if (diff === null) throw new Error(`Cannot diff ${push ? "HEAD" : staged ? "the index" : "the working tree"} against ${base.label}`);
      const parsed = parseUnifiedDiff(diff);
      for (const [path, lines] of parsed.files) files.set(path, lines);
      for (const path of parsed.deleted) deleted.add(path);
      renamed = parsed.renamed;
      unpatched = parsed.unpatched;
    } else if (initial) {
      for (const entry of await this.#list(root, ["ls-tree", "-rz", head])) {
        files.set(entry.slice(entry.indexOf("\t") + 1), entry.startsWith("100") ? "all" : new Set());
      }
    } else if (staged) {
      for (const { path, mode } of await stagedEntries(root)) {
        files.set(path, mode.startsWith("100") ? "all" : new Set());
      }
    }
    if (!staged && !push) {
      const cached = base === null ? ["--cached"] : [];
      for (const entry of await this.#list(root, ["ls-files", "-z", ...cached, "--others", "--exclude-standard"])) {
        const path = entry.replace(/\/$/u, "");
        const stat = await lstat(join(root, path));
        if (stat.isFile()) deleted.delete(path);
        files.set(path, stat.isFile() ? "all" : new Set());
      }
    }
    return Object.freeze({
      head,
      ...(push ? { push } : {}),
      base: base?.commit ?? null,
      baseRef: base?.label ?? null,
      files,
      deleted: Object.freeze([...deleted].sort()),
      ...(unpatched?.size ? { unpatched } : {}),
      ...(renamed?.size ? { renamed } : {}),
      staged,
    });
  }

  public async addedLines(root: string, path: string, changes: ChangeSet): Promise<number | null> {
    const content = changes.push && changes.head
      ? await this.#blob(root, path, changes.head)
      : await this.content(root, path, changes.staged);
    if (content === null) return null;
    if (!content.length || content.subarray(0, 8000).includes(0)) return 0;
    if (!changes.unpatched?.has(path)) return textLineCount(content);
    // --text forces patch output even when --numstat still reports a binary file.
    if (!changes.base) return null;
    const diff = await diffHeaders(root, [
      "--literal-pathspecs", ...diffArgs(changes.staged), "--text", changes.base,
      ...(changes.push && changes.head ? [changes.head] : []), "--", path,
    ]);
    const lines = diff === null ? undefined : parseUnifiedDiff(diff).files.get(path);
    return lines === "all" ? null : lines?.size ?? null;
  }

  public async content(root: string, path: string, staged: boolean): Promise<Buffer | null> {
    if (staged) return await this.#blob(root, path);
    const file = join(root, path);
    const stat = await lstat(file).catch(() => null);
    if (stat?.isSymbolicLink()) return readlink(file, { encoding: "buffer" });
    return stat?.isFile() ? readFile(file) : null;
  }

  public async show(root: string, revision: string, path: string, maxBytes?: number): Promise<string | null> {
    return (await this.#blob(root, path, revision, maxBytes))?.toString("utf8") ?? null;
  }

  /** Resolve the entry first so an absent file is distinct from a blob Git fails to read. */
  async #blob(root: string, path: string, revision?: string, maxBytes?: number): Promise<Buffer | null> {
    const lookup = revision === undefined ? ["ls-files", "--stage", "-z"] : ["ls-tree", "-z", revision];
    const entry = await gitOutput(root, ["--literal-pathspecs", ...lookup, "--", path]);
    // Only blobs at stage zero or in the requested tree, excluding gitlinks and directory matches.
    const match = /^(?:100[0-7]{3}|120000) (?:blob )?([0-9a-f]+)(?: 0)?\t([^\0]+)\0$/u.exec(entry.toString("utf8"));
    if (match?.[1] === undefined || match[2] !== path) return null;
    return await gitOutput(root, ["cat-file", "blob", match[1]], maxBytes);
  }

  async #base(root: string, explicit: string | undefined, push: boolean): Promise<{ commit: string; label: string }> {
    if (explicit !== undefined) {
      const commit = push ? await this.#commit(root, explicit) : await this.#mergeBase(root, explicit);
      if (commit === null) throw new Error(push
        ? `Fetch the destination before pushing. Commit ${explicit} is unavailable.`
        : `Base ${explicit} is not a commit reachable from HEAD`);
      return { commit, label: explicit };
    }
    const remoteHead = await this.#git(root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
    const candidates = remoteHead === null
      ? defaultBranchCandidates
      : [remoteHead.trim(), ...defaultBranchCandidates];
    for (const candidate of candidates) {
      const commit = await this.#mergeBase(root, candidate);
      if (commit !== null) return { commit, label: candidate };
    }
    throw new Error(
      `No merge-base with the default branch (tried ${candidates.join(", ")}). ` +
        "Fetch the default branch with enough history (for example actions/checkout with fetch-depth: 0) or pass --base.",
    );
  }

  async #commit(root: string, ref: string): Promise<string | null> {
    const commit = await this.#git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
    return commit?.trim() ?? null;
  }

  async #mergeBase(root: string, ref: string): Promise<string | null> {
    const commit = await this.#commit(root, ref);
    if (commit === null) return null;
    const output = await this.#git(root, ["merge-base", "HEAD", commit]);
    return output === null ? null : output.trim();
  }

  async #list(root: string, args: readonly string[]): Promise<readonly string[]> {
    const output = await gitOutput(root, args);
    return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(output).split("\0").filter((path) => path.length > 0);
  }

  async #git(root: string, args: readonly string[]): Promise<string | null> {
    const result = await this.process.run("git", args, { cwd: root, timeoutMs: 60_000 });
    return result.exitCode === 0 ? completeStdout(result, "Git output") : null;
  }
}

/**
 * Keep workspace tools off unstaged inputs, including undeclared dependencies between units.
 * The temporary repository shares local Git objects only. No checkout, stash, branch or
 * worktree registration is changed in the caller. Git may supply a private commit index.
 */
export async function withStagedCheckout(root: string, run: (directory: string) => Promise<void>): Promise<void> {
  await withCheckout(root, (await gitOutput(root, ["write-tree"])).toString("ascii").trim(), run);
}

/** Runs against the files of a commit or tree, in a temporary repository that is removed afterwards. */
export async function withCheckout<T>(root: string, tree: string, run: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "railguard-tree-"));
  const options = { timeout: 60_000, windowsHide: true, env: withoutGitRepository(process.env) };
  try {
    await execute("git", ["clone", "--local", "--shared", "--no-checkout", "--quiet", "--", root, directory], options);
    await execute("git", ["-C", directory, "read-tree", "--reset", "-u", tree], options);
    return await run(await realpath(directory));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Git data must reach the caller intact, unlike the bounded diagnostics of a process run. */
async function gitOutput(root: string, args: readonly string[], maxBuffer = Infinity): Promise<Buffer> {
  const { stdout } = await execute("git", args, {
    cwd: root, encoding: "buffer", maxBuffer, timeout: 60_000, windowsHide: true,
  });
  return stdout;
}

function diffArgs(staged: boolean): string[] {
  return [
    "-c", "core.quotePath=true", ...(staged ? stagedDiff : ["diff"]),
    "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=none", "--submodule=short",
    "--src-prefix=a/", "--dst-prefix=b/", "--no-abbrev", "--patch", "--unified=0", "--inter-hunk-context=0",
    "--output-indicator-new=>", "--output-indicator-old=<",
  ];
}

/** Discard patch bodies as they arrive, even when a single added or removed line spans many chunks. */
async function diffHeaders(root: string, args: readonly string[]): Promise<string | null> {
  const child = spawn("git", args, {
    cwd: root, stdio: ["ignore", "pipe", "ignore"], timeout: 60_000, windowsHide: true,
  });
  const headers: string[] = [];
  let partial: string | null = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = chunk.split("\n");
    for (const [index, line] of lines.entries()) {
      if (partial === "" && (line.startsWith(">") || line.startsWith("<"))) partial = null;
      if (partial !== null) partial += line;
      if (index === lines.length - 1) break;
      if (partial !== null) headers.push(partial);
      partial = "";
    }
  });
  const [code] = await once(child, "close");
  return code === 0 ? headers.join("\n") : null;
}
