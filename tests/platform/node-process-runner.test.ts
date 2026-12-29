import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { completeStdout, TruncatedOutputError } from "../../src/domain/verification/checks.js";
import {
  gitRepositoryVariables,
  NodeProcessRunner,
  withoutGitRepository,
} from "../../src/adapters/platform/process/node-process-runner.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: withoutGitRepository(process.env) }).trim();

/** A repository with a module below its root, checked out again in a linked worktree. */
async function linkedWorktree() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "railguard-runner-")));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const main = join(base, "main");
  await mkdir(join(main, "apps/api"), { recursive: true });
  await writeFile(join(main, "apps/api/go.mod"), "module example.com/api\n");
  git(base, "init", "-q", main);
  git(main, "add", ".");
  git(main, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "initial");
  const worktree = join(base, "linked");
  git(main, "worktree", "add", "-q", worktree);
  // A hook in a linked worktree runs with an absolute GIT_DIR and no GIT_WORK_TREE.
  const hookEnvironment = { ...process.env, GIT_DIR: git(worktree, "rev-parse", "--absolute-git-dir"), GIT_INDEX_FILE: "index" };
  return { worktree, module: join(worktree, "apps/api"), hookEnvironment };
}

describe("NodeProcessRunner environment", () => {
  it("drops exactly the variables Git lists as local to a repository", () => {
    expect([...gitRepositoryVariables].sort()).toEqual(git(tmpdir(), "rev-parse", "--local-env-vars").split("\n").sort());
    expect(withoutGitRepository({ GIT_DIR: "/r/.git", GIT_INDEX_FILE: "i", GIT_AUTHOR_NAME: "a", PATH: "/bin" }))
      .toEqual({ GIT_AUTHOR_NAME: "a", PATH: "/bin" });
  });

  it("lets a tool below the root of a linked worktree find the worktree under a hook's environment", async () => {
    const { worktree, module, hookEnvironment } = await linkedWorktree();
    const toplevel = async (runner: NodeProcessRunner) =>
      completeStdout(await runner.run("git", ["rev-parse", "--show-toplevel"], { cwd: module }), "Git root").trim();

    expect(await toplevel(new NodeProcessRunner(() => hookEnvironment))).toBe(module);
    expect(await toplevel(new NodeProcessRunner(() => withoutGitRepository(hookEnvironment)))).toBe(worktree);
  });
});

describe.skipIf(process.platform === "win32")("NodeProcessRunner bounds", () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  async function sleeper(): Promise<{ cwd: string; pid: () => Promise<number> }> {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "railguard-runner-")));
    cleanups.push(() => rm(cwd, { recursive: true, force: true }));
    const { readFile } = await import("node:fs/promises");
    return { cwd, pid: async () => Number((await readFile(join(cwd, "pid"), "utf8")).trim()) };
  }

  it("ends every process a timed-out command started, not only the shell", async () => {
    const { cwd, pid } = await sleeper();
    const started = Date.now();

    const result = await new NodeProcessRunner().run("sh", ["-c", "sleep 30 & echo $! > pid; wait"], { cwd, timeoutMs: 500 });

    expect(result).toMatchObject({ exitCode: null, timedOut: true });
    expect(Date.now() - started).toBeLessThan(5_000);
    await new Promise((done) => setTimeout(done, 100));
    expect(alive(await pid())).toBe(false);
  });

  it("ends the whole command when the run is aborted", async () => {
    const { cwd, pid } = await sleeper();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 500);

    const result = await new NodeProcessRunner().run("sh", ["-c", "sleep 30 & echo $! > pid; wait"], { cwd, signal: controller.signal });

    expect(result.exitCode).toBeNull();
    await new Promise((done) => setTimeout(done, 100));
    expect(alive(await pid())).toBe(false);
  });

  it("keeps complete stdout usable when only stderr was truncated", async () => {
    const result = await new NodeProcessRunner().run("sh", ["-c", "yes noise | head -c 10000000 >&2; echo FINAL"], { cwd: tmpdir() });

    expect(result.stderr).toContain("earlier bytes of output were left out");
    expect(completeStdout(result, "Report")).toBe("FINAL\n");
  });

  it("hands every line of a long output to its reader, whole", async () => {
    const lines: string[] = [];
    const result = await new NodeProcessRunner().run(
      "sh", ["-c", "echo first; yes ñandú | head -c 10000000; echo; printf 'no newline'"],
      { cwd: tmpdir(), onLine: (line) => lines.push(line) },
    );

    expect(result).toMatchObject({ exitCode: 0, stdout: "" });
    expect(lines[0]).toBe("first");
    expect(lines.at(-1)).toBe("no newline");
    expect(new Set(lines.slice(1, -2))).toEqual(new Set(["ñandú"]));
    expect(lines.slice(0, -1).join("\n").length).toBeGreaterThan(7_000_000);
  });

  it("stops the command and fails when the reader of its lines fails", async () => {
    const run = new NodeProcessRunner().run("sh", ["-c", "yes; sleep 30"], {
      cwd: tmpdir(), onLine: () => { throw new Error("Malformed line"); },
    });

    await expect(run).rejects.toThrow("Malformed line");
  }, 5_000);

  it("keeps the end of a long output, where a tool reports its verdict", async () => {
    const result = await new NodeProcessRunner().run("sh", ["-c", "yes noise | head -c 10000000; echo; echo FINAL"], { cwd: tmpdir() });

    expect(result.exitCode).toBe(0);
    expect(() => completeStdout(result, "Report")).toThrow(TruncatedOutputError);
    expect(result.stdout).toBeNull();
    const tail = result.stdout ?? result.stdoutTail;
    expect(tail.endsWith("FINAL\n")).toBe(true);
    expect(tail.startsWith("noise\n")).toBe(true);
    expect(result.stderr).toMatch(/^\[\d+ earlier bytes of output were left out\]\n$/u);
  });
});
