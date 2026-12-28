import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { HookConnections, NotACheckoutError } from "../../src/adapters/platform/git/hook-connection.js";
import { NodeProcessRunner } from "../../src/adapters/platform/process/node-process-runner.js";
import type { ProcessRunner } from "../../src/domain/verification/checks.js";

const execute = promisify(execFile);
const runner = new NodeProcessRunner();
const connections = new HookConnections(runner);
const folders: string[] = [];

afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

/** A folder that governs `app` with both hooks installed, and `app` itself. */
async function governed() {
  const events = ["pre-commit", "pre-push"];
  const folder = await realpath(await mkdtemp(join(tmpdir(), "railguard-hooks-")));
  folders.push(folder);
  const root = join(folder, "app");
  await mkdir(join(folder, ".railguard/hooks"), { recursive: true });
  await writeFile(join(folder, ".railguard/project.yaml"), "schema: railguard/project/v1\nscope: repositories\ntargets: []\nselections: []\n");
  await writeFile(join(folder, ".railguard/lock.json"), JSON.stringify({ artifacts: events.map((event) => ({ path: `.railguard/hooks/${event}` })) }));
  for (const event of events) await writeFile(join(folder, ".railguard/hooks", event), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const git = async (...args: string[]) => await execute("git", ["-C", root, "-c", "user.email=dev@example.test", "-c", "user.name=Dev", ...args]);
  await execute("git", ["init", "-q", "-b", "main", root]);
  await git("commit", "-q", "--allow-empty", "-m", "start");
  return { folder, root, git };
}

describe("hook connection", () => {
  it("connects one linked worktree and leaves its clone alone", async () => {
    const { folder, root, git } = await governed();
    const worktree = join(folder, "fix");
    await git("worktree", "add", "-q", "-b", "fix", worktree);

    expect(await connections.connect(worktree)).toEqual({ kind: "connected", directory: folder });
    expect([await connections.isConnected(worktree), await connections.isConnected(root)]).toEqual([true, false]);
    await expect(execute("git", ["-C", worktree, "commit", "-q", "--allow-empty", "-m", "blocked"])).rejects.toThrow();
    await git("commit", "-q", "--allow-empty", "-m", "not checked");

    expect(await connections.disconnect(worktree)).toEqual({ kind: "disconnected" });
    expect(await connections.isConnected(worktree)).toBe(false);
  });

  it("lets go of a checkout only when asked to", async () => {
    const { folder, root } = await governed();
    await connections.connect(root);
    await rm(join(folder, ".railguard/lock.json"));
    await expect(connections.connect(root)).rejects.toThrow("not installed. Run railguard sync --yes");
    expect(await connections.isConnected(root)).toBe(true);

    await writeFile(join(folder, ".railguard/lock.json"), JSON.stringify({ artifacts: [] }));
    expect(await connections.connect(root)).toEqual({ kind: "off", directory: folder });
    expect(await connections.isConnected(root)).toBe(true);

    // The hooks of a branch where only one was installed do not replace the ones there were.
    await writeFile(join(folder, ".railguard/lock.json"), JSON.stringify({ artifacts: [{ path: ".railguard/hooks/pre-push" }] }));
    await rm(join(folder, ".railguard/hooks/pre-commit"));
    await expect(connections.connect(root)).rejects.toThrow("pre-commit is missing or cannot run");
    await expect(execute("git", ["-C", root, "commit", "-q", "--allow-empty", "-m", "blocked"])).rejects.toThrow();
    expect(await connections.disconnect(root)).toEqual({ kind: "disconnected" });
  });

  it("does not connect with a Git that would ignore the hooks, nor what is not a checkout", async () => {
    const { folder, root } = await governed();
    const old: ProcessRunner = {
      run: async (command, args, options) => {
        const result = await runner.run(command, args, options);
        return args[0] === "version" ? { ...result, stdout: "git version 2.53.0\n" } : result;
      },
    };
    expect(await new HookConnections(old).connect(root)).toMatchObject({ kind: "unavailable", unsupported: true });
    expect(await connections.isConnected(root)).toBe(false);
    await expect(connections.connect(join(folder, "missing"))).rejects.toBeInstanceOf(NotACheckoutError);
  });
});
