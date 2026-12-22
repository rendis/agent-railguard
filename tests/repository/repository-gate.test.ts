import { execFile } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { NodeRepositoryGate } from "../../src/adapters/platform/repository-gate/node-repository-gate.js";
import { relativePosixPath } from "../../src/domain/shared/types.js";
import { createTempRepository } from "../helpers/temp-repository.js";

const execute = promisify(execFile);

describe("NodeRepositoryGate", () => {
  it("explains how to initialize Git before the first mutable plan", async () => {
    const repository = await createTempRepository({});
    try {
      const result = await new NodeRepositoryGate().check(repository.root);

      expect(result.kind).toBe("blocked");
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "repository.gate.git-uninitialized",
          action: expect.stringContaining("git init"),
        }),
      );
    } finally {
      await repository.cleanup();
    }
  });

  it("accepts the writable top-level of a plain non-bare worktree", async () => {
    const repository = await gitRepository({ "README.md": "# Ready\n" });
    try {
      const result = await new NodeRepositoryGate().check(repository.root);

      expect(result.kind).toBe("ready");
      expect(result.rootRealPath).toBe(await realpath(repository.root));
      expect(result.diagnostics).toEqual([]);
    } finally {
      await repository.cleanup();
    }
  });

  it("blocks a nested invocation before a mutable plan is prepared", async () => {
    const repository = await gitRepository({ "service/main.go": "package main\n" });
    try {
      const result = await new NodeRepositoryGate().check(join(repository.root, "service"));

      expect(result.kind).toBe("blocked");
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({ code: "repository.gate.not-top-level", severity: "blocked" }),
      );
    } finally {
      await repository.cleanup();
    }
  });

  it("works beside submodules and LFS files and refuses only paths inside them", async () => {
    const library = await gitRepository({ "lib.txt": "library\n" });
    const repository = await gitRepository({ ".gitattributes": "*.bin filter=lfs diff=lfs merge=lfs -text\nlocked.md filter=lfs\n" });
    const git = (root: string, ...args: string[]) => execute("git", [
      "-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "protocol.file.allow=always", ...args,
    ]);
    try {
      await git(library.root, "add", ".");
      await git(library.root, "commit", "--quiet", "-m", "library");
      await git(repository.root, "submodule", "--quiet", "add", library.root, ".claude/skills");
      await git(repository.root, "add", ".");

      const gate = new NodeRepositoryGate();
      const paths = (...values: string[]) => gate.checkPaths(repository.root, values.map((value) => relativePosixPath(value)));
      expect(await gate.check(repository.root)).toMatchObject({ kind: "ready", diagnostics: [] });
      expect(await paths("AGENTS.md", ".claude/settings.json", ".claude/skills-other/SKILL.md")).toEqual([]);
      expect(await paths("AGENTS.md", ".claude/skills/testing/SKILL.md")).toEqual([expect.objectContaining({
        code: "repository.gate.submodule-path", severity: "blocked", evidence: [".claude/skills/testing/SKILL.md"],
      })]);
      expect(await paths("AGENTS.md", "locked.md")).toEqual([expect.objectContaining({
        code: "repository.gate.lfs-path", severity: "blocked", evidence: ["locked.md"],
      })]);
    } finally {
      await Promise.all([library.cleanup(), repository.cleanup()]);
    }
  });

  it.each([
    ".env", ".env.local", ".env-local", ".env.development", ".env.production",
    ".env.test", ".npmrc", ".pypirc", "id_rsa", "id_ed25519",
    "test.key", "test.p12", "test.pem", "test.pfx",
  ])("does not reject unrelated tracked file %s by name", async (path) => {
    const repository = await gitRepository({ [path]: "fixture-only-value\n" });
    try {
      await execute("git", ["-C", repository.root, "add", "."]);
      expect(await new NodeRepositoryGate().check(repository.root)).toMatchObject({
        kind: "ready",
        diagnostics: [],
      });
    } finally {
      await repository.cleanup();
    }
  });

  it("blocks an active Git lock instead of racing another Git operation", async () => {
    const repository = await gitRepository({});
    try {
      await writeFile(join(repository.root, ".git", "index.lock"), "");

      const result = await new NodeRepositoryGate().check(repository.root);

      expect(result.kind).toBe("blocked");
      expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
        "repository.gate.git-lock-present",
      );
    } finally {
      await repository.cleanup();
    }
  });
});

async function gitRepository(files: Readonly<Record<string, string>>) {
  const repository = await createTempRepository(files);
  await execute("git", ["init", "--quiet", repository.root]);
  await mkdir(join(repository.root, ".git"), { recursive: true });
  return repository;
}
