import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  parseRenamedLines,
  parseUnifiedDiff,
  type ChangedLines,
  type ChangeSet,
  type ChangeSetReader,
  type ProcessRunner,
} from "../../../domain/verification/checks.js";

const execute = promisify(execFile);
const defaultBranchCandidates = ["origin/main", "origin/master", "main", "master"];

/**
 * Computes what the working tree changed relative to a base commit. Without an explicit base it
 * uses the merge-base with the remote default branch (or a local main/master), so a branch is
 * judged by everything it adds. A repository with commits but no resolvable default branch, such
 * as a shallow CI checkout, is rejected instead of being compared with itself. With `staged` it reads
 * the index instead, so a commit is judged by exactly what it will hold; a commit that stages no
 * file holds nothing new.
 */
export class NodeChangeSetReader implements ChangeSetReader {
  public constructor(private readonly process: ProcessRunner) {}

  public async read(root: string, baseRef?: string, options: { readonly staged?: boolean } = {}): Promise<ChangeSet> {
    const staged = options.staged === true;
    const head = await this.#git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    const base = head === null ? null : await this.#base(root, baseRef);
    const files = new Map<string, ChangedLines>();
    const deleted: string[] = [];
    const renamed = new Map<string, string>();
    const untracked = staged ? [] : ["--others", "--exclude-standard"];
    if (base === null) {
      for (const path of await this.#list(root, ["ls-files", "-z", "--cached", ...untracked])) {
        files.set(path, "all");
      }
      return Object.freeze({ base: null, baseRef: null, files, deleted: Object.freeze(deleted), staged });
    }
    // A commit that stages no file, such as an empty commit carrying a trailer, adds nothing to judge.
    if (staged && (await this.process.run("git", ["diff", "--cached", "--quiet", "HEAD", "--"], { cwd: root, timeoutMs: 60_000 })).exitCode === 0) {
      return Object.freeze({ base: base.commit, baseRef: base.label, files, deleted: Object.freeze(deleted), staged });
    }
    const diff = await diffHeaders(root, [
      "-c", "core.quotePath=false",
      "diff", ...(staged ? ["--cached"] : []), "--no-ext-diff", "--no-color", "--no-renames", "--raw", "--patch", "--unified=0",
      "--output-indicator-new=>", "--output-indicator-old=<", base.commit, "--",
    ]);
    if (diff === null) throw new Error(`Cannot diff the ${staged ? "index" : "working tree"} against ${base.label}`);
    const parsed = parseUnifiedDiff(diff);
    for (const [path, lines] of parsed.files) files.set(path, lines);
    deleted.push(...parsed.deleted);
    // A moved file is a deletion and an addition for the tests it carries, but only the lines the
    // move changed are new: a second pass with rename detection, over those paths alone.
    const added = [...parsed.files.keys()];
    if (added.length > 0 && parsed.deleted.length > 0 && added.length + parsed.deleted.length <= 2000) {
      const moves = await diffHeaders(root, [
        "-c", "core.quotePath=false", "--literal-pathspecs",
        "diff", ...(staged ? ["--cached"] : []), "--no-ext-diff", "--no-color", "-M", "--patch", "--unified=0",
        "--output-indicator-new=>", "--output-indicator-old=<", base.commit, "--", ...added, ...parsed.deleted,
      ]);
      for (const [path, move] of moves === null ? [] : parseRenamedLines(moves)) {
        files.set(path, new Set(move.lines));
        renamed.set(path, move.from);
      }
    }
    if (untracked.length > 0) {
      for (const path of await this.#list(root, ["ls-files", "-z", ...untracked])) files.set(path, "all");
    }
    return Object.freeze({
      base: base.commit,
      baseRef: base.label,
      files,
      deleted: Object.freeze(deleted.sort()),
      ...(renamed.size === 0 ? {} : { renamed }),
      staged,
    });
  }

  public async content(root: string, path: string, staged: boolean): Promise<Buffer | null> {
    if (!staged) return await readFile(join(root, path)).catch(() => null);
    return await this.#blob(root, path);
  }

  public async show(root: string, revision: string, path: string): Promise<string | null> {
    return (await this.#blob(root, path, revision))?.toString("utf8") ?? null;
  }

  /** Resolve the entry first so an absent file is distinct from a blob Git fails to read. */
  async #blob(root: string, path: string, revision?: string): Promise<Buffer | null> {
    const lookup = revision === undefined ? ["ls-files", "--stage", "-z"] : ["ls-tree", "-z", revision];
    const entry = await gitOutput(root, ["--literal-pathspecs", ...lookup, "--", path]);
    // Only blobs at stage zero or in the requested tree, excluding gitlinks and directory matches.
    const match = /^(?:100[0-7]{3}|120000) (?:blob )?([0-9a-f]+)(?: 0)?\t([^\0]+)\0$/u.exec(entry.toString("utf8"));
    if (match?.[1] === undefined || match[2] !== path) return null;
    return await gitOutput(root, ["cat-file", "blob", match[1]]);
  }

  async #base(root: string, explicit: string | undefined): Promise<{ commit: string; label: string }> {
    if (explicit !== undefined) {
      const commit = await this.#mergeBase(root, explicit);
      if (commit === null) throw new Error(`Base ${explicit} is not a commit reachable from HEAD`);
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

  async #mergeBase(root: string, ref: string): Promise<string | null> {
    if ((await this.#git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])) === null) return null;
    const output = await this.#git(root, ["merge-base", "HEAD", ref]);
    return output === null ? null : output.trim();
  }

  async #list(root: string, args: readonly string[]): Promise<readonly string[]> {
    const output = await gitOutput(root, args);
    return output.toString("utf8").split("\0").filter((path) => path.length > 0);
  }

  async #git(root: string, args: readonly string[]): Promise<string | null> {
    const result = await this.process.run("git", args, { cwd: root, timeoutMs: 60_000 });
    return result.exitCode === 0 ? result.stdout : null;
  }
}

/** Git data must reach the caller intact, unlike the bounded diagnostics of a process run. */
async function gitOutput(root: string, args: readonly string[]): Promise<Buffer> {
  const { stdout } = await execute("git", args, {
    cwd: root, encoding: "buffer", maxBuffer: Infinity, timeout: 60_000, windowsHide: true,
  });
  return stdout;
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
