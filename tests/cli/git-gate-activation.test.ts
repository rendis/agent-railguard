import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTempRepository } from "../helpers/temp-repository.js";
import { cli, execute, goRepository } from "../helpers/cli.js";

describe("Git hook activation", () => {
  const install = (root: string, env?: NodeJS.ProcessEnv) => cli([
    "init", "--add", "verification-profile:change-guard", "git-gate:pre-commit-check",
    "--harness", "codex", "--yes", "--cwd", root,
  ], env);

  it("never activates a sibling's executables and uses an enabled worktree scope for both keys", { tags: ["portable"] }, async () => {
    const repository = await goRepository("isolated-hooks");
    const sibling = await createTempRepository({});
    try {
      const root = repository.root;
      const git = (...args: string[]) => execute("git", ["-C", root, ...args]);
      await git("-c", "user.email=a@b", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "base");
      await git("worktree", "add", "--detach", sibling.root);
      const hooks = join(sibling.root, ".railguard/hooks");
      await mkdir(hooks, { recursive: true });
      await writeFile(join(hooks, "post-checkout"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const siblingHooks = async () => (await git("-C", sibling.root, "rev-parse", "--git-path", "hooks/post-checkout")).stdout;
      const before = await siblingHooks();

      const blocked = await install(root);
      expect.soft(blocked.code, blocked.stdout + blocked.stderr).toBe(5);
      expect.soft(blocked.stdout + blocked.stderr).toContain("extensions.worktreeConfig");
      expect.soft(await siblingHooks()).toBe(before);
      await expect(stat(join(root, ".railguard"))).rejects.toMatchObject({ code: "ENOENT" });

      await git("config", "--local", "extensions.worktreeConfig", "true");
      const init = await install(root);
      expect(init.code, init.stdout + init.stderr).toBe(0);
      expect((await cli(["sync", "--yes", "--cwd", root])).code).toBe(0);
      expect(await siblingHooks()).toBe(before);
      for (const key of ["core.hooksPath", "railguard.hooksPath"]) {
        expect((await git("config", "--worktree", "--get", key)).stdout.trim()).toBe(".railguard/hooks");
        await expect(git("config", "--local", "--get", key)).rejects.toMatchObject({ code: 1 });
      }
      expect((await cli(["remove", "--all", "--yes", "--cwd", root])).code).toBe(0);
      for (const key of ["core.hooksPath", "railguard.hooksPath"]) {
        await expect(git("config", "--worktree", "--get", key)).rejects.toMatchObject({ code: 1 });
      }
      expect(await siblingHooks()).toBe(before);
    } finally {
      await Promise.all([repository.cleanup(), sibling.cleanup()]);
    }
  });

  it("preserves ownership when worktree configuration is enabled after installation", { tags: ["portable"] }, async () => {
    const { root, cleanup } = await goRepository("existing-hooks");
    const git = (...args: string[]) => execute("git", ["-C", root, ...args]);
    try {
      expect((await install(root)).code).toBe(0);
      await git("config", "--local", "extensions.worktreeConfig", "true");
      await git("config", "--worktree", "example.setting", "keep");
      const status = await cli(["status", "--cwd", root]);
      expect.soft(status.code, status.stdout).toBe(0);
      expect((await cli(["sync", "--yes", "--cwd", root])).code).toBe(0);
      const removed = await cli(["remove", "--all", "--yes", "--cwd", root]);
      expect(removed.code, removed.stdout).toBe(0);
      for (const key of ["core.hooksPath", "railguard.hooksPath"]) {
        await expect(git("config", "--get", key)).rejects.toMatchObject({ code: 1 });
      }
      expect((await git("config", "--worktree", "example.setting")).stdout.trim()).toBe("keep");
    } finally {
      await cleanup();
    }
  });

  it("rejects a sibling checkout’s absolute hooks directory even when the relative name matches", async () => {
    const repository = await goRepository("sibling-hooks");
    const sibling = await createTempRepository({});
    try {
      const root = repository.root;
      const git = (...args: string[]) => execute("git", ["-C", root, ...args]);
      const hooks = join(sibling.root, ".railguard/hooks");
      await git("-c", "user.email=a@b", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "base");
      await git("worktree", "add", "--detach", sibling.root);
      await mkdir(hooks, { recursive: true });
      await git("config", "--local", "core.hooksPath", hooks);
      expect((await git("rev-parse", "--git-path", "hooks/pre-commit")).stdout.trim()).toBe(join(hooks, "pre-commit"));
      const blocked = await install(root);
      expect(blocked.code, blocked.stdout + blocked.stderr).toBe(5);
      expect((await git("config", "--local", "--get", "core.hooksPath")).stdout.trim()).toBe(hooks);
      await git("config", "--local", "--unset", "core.hooksPath");
      await git("config", "--local", "extensions.worktreeConfig", "true");
      expect((await install(root)).code).toBe(0);
      await git("config", "--worktree", "core.hooksPath", hooks);
      for (const command of ["status", "doctor"]) {
        const result = await cli([command, "--cwd", root, "--format", "json"]);
        expect.soft(JSON.parse(result.stdout).verdict, command).toMatch(/^(READINESS_)?BLOCKED$/);
      }
    } finally {
      await Promise.all([repository.cleanup(), sibling.cleanup()]);
    }
  });

  it("blocks observation and edits when the local ownership marker contradicts the gate", async () => {
    const repository = await goRepository("marker-drift");
    try {
      const root = repository.root;
      expect((await install(root)).code).toBe(0);
      const config = (...args: string[]) => execute("git", ["-C", root, "config", "--local", ...args]);
      await config("railguard.hooksPath", ".other");
      for (const args of [["status"], ["doctor"], ["sync", "--yes"], ["remove", "--all", "--yes"]]) {
        const result = await cli([...args, "--cwd", root, "--format", "json"]);
        expect.soft(JSON.parse(result.stdout).verdict, args.join(" ")).toMatch(/^(READINESS_)?BLOCKED$/);
      }
      expect((await config("--get", "railguard.hooksPath")).stdout.trim()).toBe(".other");
      expect((await config("--get", "core.hooksPath")).stdout.trim()).toBe(".railguard/hooks");
    } finally {
      await repository.cleanup();
    }
  });

  it("blocks when a worktree override makes Git ignore the installed hook", async () => {
    const repository = await goRepository("worktree-hooks");
    try {
      const git = (...args: string[]) => execute("git", ["-C", repository.root, ...args]);
      const init = await install(repository.root);
      expect(init.code, init.stdout + init.stderr).toBe(0);
      await git("config", "--local", "extensions.worktreeConfig", "true");
      await git("config", "--worktree", "core.hooksPath", ".husky");
      expect((await git("rev-parse", "--git-path", "hooks/pre-commit")).stdout.trim()).toBe(".husky/pre-commit");

      for (const args of [["status"], ["doctor"], ["sync", "--yes"]]) {
        const result = await cli([...args, "--cwd", repository.root, "--format", "json"]);
        expect.soft(JSON.parse(result.stdout).verdict, args.join(" ")).toMatch(/^(READINESS_)?BLOCKED$/);
      }
      expect((await git("config", "--worktree", "--get", "core.hooksPath")).stdout.trim()).toBe(".husky");
      expect((await git("config", "--local", "--get", "core.hooksPath")).stdout.trim()).toBe(".railguard/hooks");
    } finally {
      await repository.cleanup();
    }
  });

  it("checks command precedence and removes only the local activation it created", async () => {
    const repository = await goRepository("owned-hooks");
    try {
      const root = repository.root;
      const env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: ".custom" };
      const blocked = await install(root, env);
      expect(blocked.code, blocked.stdout + blocked.stderr).toBe(5);
      await expect(execute("git", ["-C", root, "config", "--local", "--get", "core.hooksPath"])).rejects.toMatchObject({ code: 1 });
      const init = await install(root);
      expect(init.code, init.stdout + init.stderr).toBe(0);
      const status = await cli(["status", "--cwd", root, "--format", "json"], env);
      expect(JSON.parse(status.stdout).verdict).toMatch(/^(READINESS_)?BLOCKED$/);
      await execute("git", ["-C", root, "config", "--local", "--unset", "core.hooksPath"]);
      const missing = await cli(["status", "--cwd", root, "--format", "json"]);
      expect(JSON.parse(missing.stdout).verdict).toMatch(/^(READINESS_)?BLOCKED$/);
      expect((await cli(["sync", "--yes", "--cwd", root])).code).toBe(0);
      const matching = { ...env, GIT_CONFIG_VALUE_0: ".railguard/hooks" };
      const removal = await cli(["remove", "--all", "--yes", "--cwd", root], matching);
      expect(removal.code, removal.stdout + removal.stderr).toBe(0);
      for (const key of ["core.hooksPath", "railguard.hooksPath"]) {
        await expect(execute("git", ["-C", root, "config", "--local", "--get", key])).rejects.toMatchObject({ code: 1 });
      }
    } finally {
      await repository.cleanup();
    }
  });

  it("preserves a matching local hooks path that predates installation on remove --all", async () => {
    const repository = await goRepository("borrowed-hooks");
    try {
      const config = (...args: string[]) => execute("git", ["-C", repository.root, "config", "--local", ...args]);
      await config("core.hooksPath", ".railguard/hooks");
      const init = await install(repository.root);
      expect(init.code, init.stdout + init.stderr).toBe(0);
      const removal = await cli(["remove", "--all", "--yes", "--cwd", repository.root, "--format", "json"]);
      expect(removal.code, removal.stdout).toBe(0);
      await expect(stat(join(repository.root, ".railguard/hooks/pre-commit"))).rejects.toMatchObject({ code: "ENOENT" });
      expect((await config("--get", "core.hooksPath")).stdout.trim()).toBe(".railguard/hooks");
    } finally {
      await repository.cleanup();
    }
  });

  it("never activates a path declared by an untrusted lock when inspecting a clone", async () => {
    const repository = await goRepository("foreign-hooks");
    try {
      await mkdir(join(repository.root, ".railguard"));
      await mkdir(join(repository.root, "foreign"));
      const lock = { local_effects: [{ kind: "git-config", key: "core.hooksPath", expected_value: "foreign" }] };
      await writeFile(join(repository.root, ".railguard/lock.json"), JSON.stringify(lock));
      for (const command of ["scan", "status", "doctor"]) {
        const result = await cli([command, "--cwd", repository.root]);
        expect(result.code, result.stdout + result.stderr).not.toBe(70);
        await expect(execute("git", ["-C", repository.root, "config", "--local", "--get", "core.hooksPath"]))
          .rejects.toMatchObject({ code: 1 });
      }
    } finally {
      await repository.cleanup();
    }
  });
});
