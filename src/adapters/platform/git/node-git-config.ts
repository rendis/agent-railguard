import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { GitConfigPort, GitConfigValue } from "../../../domain/planning/model.js";

const execute = promisify(execFile);

/** Read the activation and its ownership marker from the same Git scope. */
export class NodeGitConfig implements GitConfigPort {
  public async get(
    rootRealPath: string,
    key: "core.hooksPath",
    target?: "local" | "worktree",
  ): Promise<GitConfigValue> {
    const scope = await configScope(rootRealPath, target);
    const source = scope === "worktree" ? "--worktree" : "--local";
    const [value, effective, ownedPath] = await Promise.all([
      readConfig(rootRealPath, key, source),
      readConfig(rootRealPath, key),
      readConfig(rootRealPath, "railguard.hooksPath", source),
    ]);
    // Enabling worktreeConfig does not move an existing activation into config.worktree.
    if (!target && scope === "worktree" && value === null && ownedPath === null && effective !== null) {
      const existing = await this.get(rootRealPath, key, "local");
      if (existing.kind === "value") return existing;
    }
    if (value !== null && effective === null) throw new Error(`Git ignored the local ${key} setting`);
    const metadata = {
      ...(scope === undefined ? {} : { scope }),
      ...(ownedPath === null ? {} : { ownedPath }),
      ...(effective === null || effective === value ? {} : { override: effective }),
    };
    if (value === null) return Object.freeze({ kind: "absent", ...metadata });
    const worktreeRelative = isAbsolute(value) ? await relativeToWorktree(rootRealPath, value) : null;
    return Object.freeze({
      kind: "value",
      value,
      ...metadata,
      ...(worktreeRelative === null ? {} : { worktreeRelative }),
    });
  }

  public async set(root: string, key: "core.hooksPath", next: GitConfigValue): Promise<void> {
    if (next.scope === "shared") throw new Error("Refusing to change shared Git hook settings");
    const source = next.scope === "worktree" ? "--worktree" : "--local";
    await writeConfig(root, source, key, next.kind === "value" ? next.value : null);
    await writeConfig(root, source, "railguard.hooksPath", next.ownedPath ?? null);
  }
}

async function configScope(root: string, target?: "local" | "worktree"): Promise<GitConfigValue["scope"]> {
  if (target !== "local" && await readConfig(root, "extensions.worktreeConfig", "--local") === "true") {
    // --git-path would resolve a symlink before we could reject it.
    const { stdout } = await execute("git", ["-C", root, "rev-parse", "--absolute-git-dir"]);
    const file = await lstat(resolve(stdout.slice(0, -1), "config.worktree")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (file && !file.isFile()) throw new Error("Expected a regular Git config.worktree file");
    return "worktree";
  }
  const { stdout } = await execute("git", ["-C", root, "worktree", "list", "--porcelain", "-z"]);
  return stdout.includes("\0\0worktree ") ? "shared" : undefined;
}

async function readConfig(root: string, key: string, source?: "--local" | "--worktree"): Promise<string | null> {
  const scope = source ? [source, "--get-all"] : ["--get"];
  if (key === "extensions.worktreeConfig") scope.push("--type=bool");
  try {
    const { stdout } = await execute("git", ["-C", root, "config", "--null", ...scope, key]);
    const values = stdout.slice(0, -1).split("\0");
    if (values.length !== 1) throw new Error(`Expected one ${key} value, observed ${values.length}`);
    return values[0]!;
  } catch (error) {
    if (isExitCode(error, 1)) return null;
    throw error;
  }
}

async function writeConfig(root: string, source: "--local" | "--worktree", key: string, value: string | null): Promise<void> {
  const args = value === null ? ["--unset", key] : [key, value];
  try {
    await execute("git", ["-C", root, "config", source, ...args]);
  } catch (error) {
    if (value === null && isExitCode(error, 5)) return;
    throw error;
  }
}

async function relativeToWorktree(rootRealPath: string, absolutePath: string): Promise<string | null> {
  const difference = relative(rootRealPath, await canonical(absolutePath));
  if (!difference || difference === ".." || difference.startsWith(`..${sep}`) || isAbsolute(difference)) return null;
  return difference.split(sep).join("/");
}

async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

function isExitCode(error: unknown, code: number): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
